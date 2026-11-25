/* Restrained session health banner, handoff continuity, read-only Jarvis advice,
 * personal L1 isolated worktree cards, Project Supervisor Bot preset, and tray preference. */
(function (root) {
  'use strict';

  var WARN_THRESHOLD = 2;
  var RECOMMEND_THRESHOLD = 3;
  var activeController = null;

  function tr(zh, en) {
    if (root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function') {
      return root.OpenBotI18n.t(zh, en);
    }
    var lang = root.document && root.document.documentElement ? root.document.documentElement.lang : '';
    return String(lang || '').toLowerCase().indexOf('en') === 0 ? en : zh;
  }

  function str(value, fallback) {
    return value === undefined || value === null ? (fallback === undefined ? '' : String(fallback)) : String(value);
  }

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatCount(value) {
    if (!Number.isSafeInteger(value) || value < 0) return tr('未知', 'Unknown');
    if (value >= 1000000) return (value / 1000000).toFixed(value % 1000000 ? 1 : 0) + 'M';
    if (value >= 1000) return (value / 1000).toFixed(value % 1000 ? 1 : 0) + 'K';
    return String(value);
  }

  function formatUsageSummary(health) {
    var overview = health && health.usageOverview ? health.usageOverview : null;
    var usage = health && health.usage ? health.usage : null;
    var accounting = usage && usage.accounting ? usage.accounting : null;
    if (!overview) {
      return {
        unknown: true,
        label: tr('真实用量：未知', 'Usage: Unknown'),
        detail: tr('尚未获取到用量回执', 'No usage receipt recorded yet')
      };
    }
    var roundsText = Number.isSafeInteger(overview.rounds) ? String(overview.rounds) : tr('未知', 'Unknown');
    var tokens = overview.tokens || {};
    var inputText = Number.isSafeInteger(tokens.input) ? formatCount(tokens.input) : tr('未知', 'Unknown');
    var outputText = Number.isSafeInteger(tokens.output) ? formatCount(tokens.output) : tr('未知', 'Unknown');
    var totalText = Number.isSafeInteger(tokens.total) ? formatCount(tokens.total) : tr('未知', 'Unknown');
    var unknownRuns = Number.isSafeInteger(overview.unknownRuns) ? overview.unknownRuns : 0;
    var conflictingRuns = Number.isSafeInteger(overview.conflictingRuns) ? overview.conflictingRuns : 0;
    var hasUnknown = Boolean(overview.hasUnknownUsage || unknownRuns > 0 || tokens.total === null);

    var costParts = [];
    if (accounting && accounting.cost && accounting.cost.byCurrency) {
      Object.keys(accounting.cost.byCurrency).forEach(function (currency) {
        var entry = accounting.cost.byCurrency[currency];
        if (entry && typeof entry.amount === 'number' && !entry.overflow) {
          costParts.push(currency + ' ' + entry.amount.toFixed(4));
        }
      });
    }

    var notes = [];
    if (unknownRuns > 0) notes.push(tr('含 ' + unknownRuns + ' 轮未知', unknownRuns + ' unknown run(s)'));
    if (conflictingRuns > 0) notes.push(tr('含 ' + conflictingRuns + ' 轮口径差异', conflictingRuns + ' conflicting run(s)'));

    var label = hasUnknown && tokens.total === null
      ? tr('真实用量：未知（轮次 ' + roundsText + '）', 'Usage: Unknown (rounds: ' + roundsText + ')')
      : tr('真实用量：总计 ' + totalText + ' · 输入 ' + inputText + ' / 输出 ' + outputText + '（轮次 ' + roundsText + '）',
          'Usage: ' + totalText + ' total · in ' + inputText + ' / out ' + outputText + ' (rounds: ' + roundsText + ')');
    if (notes.length) label += ' · ' + notes.join('，');
    if (costParts.length) label += ' · ' + costParts.join(' / ');
    return { unknown: hasUnknown, label: label, inputText: inputText, outputText: outputText, totalText: totalText, roundsText: roundsText };
  }

  function normalizeErrorPayload(err, fallbackMsg) {
    if (err && typeof err === 'object' && err.ok === false) {
      var list = Array.isArray(err.solutions) && err.solutions.length ? err.solutions : null;
      return {
        code: str(err.code, 'UW_FAILED'),
        message: str(err.message, fallbackMsg || tr('操作未完成，请核查后重试。', 'Operation did not complete.')),
        solutions: list || [
          { id: 'retry', title: tr('核对状态并重试', 'Verify state and retry'), detail: tr('刷新会话与工作区状态后重新执行。', 'Refresh session state and try again.') },
          { id: 'switch_bot', title: tr('更换可用 Bot 或只读咨询', 'Switch Bot or ask Jarvis (read-only)'), detail: tr('在目录中选择其他可用 Bot，或请贾维斯只读看一眼协助定位。', 'Switch to another ready Bot or ask Jarvis for read-only advice.') }
        ]
      };
    }
    return {
      code: str(err && err.code, 'IPC_ERROR'),
      message: str((err && err.message) || fallbackMsg, tr('请求失败，请重试。', 'Request failed. Try again.')),
      solutions: [
        { id: 'retry', title: tr('刷新当前状态后重试', 'Refresh state and retry'), detail: tr('确认连接正常、未处于退出状态后重试。', 'Confirm the app is open and retry.') },
        { id: 'switch_bot', title: tr('切换执行器或改派其他 Bot', 'Switch executor or assign another Bot'), detail: tr('更换当前 Bot 的执行器/账号，或使用项目监督官模板新建 Bot 继续。', 'Switch this Bot executor/account or create another Bot to continue.') }
      ]
    };
  }

  function leaseStatusLabel(status) {
    var map = {
      active: tr('进行中', 'Active'),
      settled: tr('待人工确认', 'Awaiting L1 confirmation'),
      quarantined: tr('已隔离保留现场', 'Quarantined (scene preserved)'),
      released: tr('已处置归档', 'Released')
    };
    return map[status] || str(status, tr('未知状态', 'Unknown'));
  }

  function leaseStatusTone(status) {
    if (status === 'settled') return 'ok';
    if (status === 'quarantined') return 'danger';
    if (status === 'active') return 'warn';
    return 'neutral';
  }

  function create(options) {
    options = options || {};
    var doc = options.document || root.document;
    var bridge = options.bridge || root.grokbot || null;
    var mountNode = options.mount || null;
    var getContext = typeof options.getContext === 'function'
      ? options.getContext
      : function () { return { spaceId: 'personal', threadId: null, projectId: null, botId: null }; };
    var onNavigateThread = typeof options.onNavigateThread === 'function' ? options.onNavigateThread : function () {};
    var onToast = typeof options.onToast === 'function' ? options.onToast : function () {};
    var onOpenSettings = typeof options.onOpenSettings === 'function' ? options.onOpenSettings : function () {};
    var onOpenCreateBot = typeof options.onOpenCreateBot === 'function' ? options.onOpenCreateBot : function () {};

    var state = {
      contextKey: '',
      health: null,
      worktreeStatus: null,
      adviceOpen: false,
      adviceQuestion: '',
      adviceBotId: '',
      adviceResult: null,
      adviceBusy: false,
      handoffBusy: false,
      worktreeBusyId: '',
      dispatchOpen: false,
      dispatchGoal: '',
      dispatchBusy: false,
      inspectedLeaseId: '',
      error: null,
      tray: { enabled: false, active: false, supported: true },
      trayBusy: false,
      trayError: null,
      presetInfo: null,
      destroyed: false
    };

    var unsubs = [];
    var trayBound = false;
    var modalPresetBound = false;
    var refreshSeq = 0;
    var REFRESH_MIN_INTERVAL_MS = 180;
    var lastRefreshAt = 0;
    var refreshTimer = null;
    var inFlightRefresh = null;
    var queuedRefresh = false;

    function resolveCtx() {
      var ctx = null;
      try { ctx = getContext(); } catch (_) { ctx = null; }
      ctx = ctx && typeof ctx === 'object' ? ctx : {};
      return {
        spaceId: str(ctx.spaceId, 'personal') || 'personal',
        threadId: ctx.threadId ? String(ctx.threadId) : null,
        projectId: ctx.projectId ? String(ctx.projectId) : null,
        botId: ctx.botId ? String(ctx.botId) : null,
        bots: Array.isArray(ctx.bots) ? ctx.bots : []
      };
    }

    function computeContextKey(ctx) {
      return [ctx.spaceId, ctx.threadId || '', ctx.projectId || '', ctx.botId || ''].join('|');
    }

    function eventMatchesContext(payload, ctx, kind) {
      if (!payload || typeof payload !== 'object') return true;
      if (payload.spaceId && payload.spaceId !== ctx.spaceId) return false;
      if (kind === 'session-health' && payload.threadId && ctx.threadId && payload.threadId !== ctx.threadId) {
        return false;
      }
      if ((kind === 'worktree-l1' || kind === 'project-watch') && payload.projectId && ctx.projectId && payload.projectId !== ctx.projectId) {
        return false;
      }
      return true;
    }

    function setError(err, fallbackMsg) {
      state.error = normalizeErrorPayload(err, fallbackMsg);
      render();
    }

    function clearError() {
      state.error = null;
    }

    function cancelScheduledRefresh() {
      if (refreshTimer !== null && typeof clearTimeout === 'function') {
        clearTimeout(refreshTimer);
      }
      refreshTimer = null;
    }

    function scheduleRefresh(payload, kind) {
      if (state.destroyed || !bridge) return;
      var ctx = resolveCtx();
      if (!eventMatchesContext(payload, ctx, kind)) return;
      var nextKey = computeContextKey(ctx);
      if (nextKey !== state.contextKey) {
        cancelScheduledRefresh();
        void refresh(ctx);
        return;
      }
      if (inFlightRefresh) {
        queuedRefresh = true;
        return;
      }
      var now = Date.now();
      var elapsed = now - lastRefreshAt;
      if (elapsed >= REFRESH_MIN_INTERVAL_MS && refreshTimer === null) {
        void refresh(ctx);
        return;
      }
      if (refreshTimer !== null) return;
      var delay = Math.max(20, REFRESH_MIN_INTERVAL_MS - Math.max(0, elapsed));
      if (typeof setTimeout === 'function') {
        refreshTimer = setTimeout(function () {
          refreshTimer = null;
          if (!state.destroyed) void refresh();
        }, delay);
      } else {
        void refresh(ctx);
      }
    }

    function syncContext() {
      if (state.destroyed || !bridge) return false;
      var ctx = resolveCtx();
      var nextKey = computeContextKey(ctx);
      if (nextKey === state.contextKey) return false;
      cancelScheduledRefresh();
      void refresh(ctx);
      return true;
    }

    async function refresh(overrideCtx) {
      if (state.destroyed || !bridge) return null;
      cancelScheduledRefresh();
      var ctx = overrideCtx || resolveCtx();
      var key = computeContextKey(ctx);
      var seq = ++refreshSeq;
      state.contextKey = key;
      lastRefreshAt = Date.now();

      var runPromise = (async function () {
        var healthPromise = (ctx.threadId || ctx.botId) && typeof bridge.sessionHealthGet === 'function'
          ? bridge.sessionHealthGet({
              spaceId: ctx.spaceId,
              ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
              ...(ctx.botId ? { botId: ctx.botId } : {})
            }).catch(function (err) { return { ok: false, message: err && err.message }; })
          : Promise.resolve(null);

        var worktreePromise = ctx.spaceId === 'personal' && typeof bridge.worktreeL1Status === 'function' && (ctx.projectId || ctx.threadId)
          ? bridge.worktreeL1Status({
              spaceId: 'personal',
              ...(ctx.projectId ? { projectId: ctx.projectId } : {})
            }).catch(function (err) { return { ok: false, message: err && err.message }; })
          : Promise.resolve(null);

        var results = await Promise.all([healthPromise, worktreePromise]);
        if (state.destroyed || seq !== refreshSeq) return null;

        var healthRes = results[0];
        if (healthRes && healthRes.ok === true) {
          state.health = healthRes;
        } else if (healthRes && healthRes.ok === false && ctx.threadId) {
          state.health = null;
          state.error = normalizeErrorPayload(healthRes, tr('读取会话健康状态失败', 'Failed to load session health'));
        } else {
          state.health = null;
        }

        var wtRes = results[1];
        if (wtRes && wtRes.ok === true) {
          state.worktreeStatus = wtRes;
        } else {
          state.worktreeStatus = null;
        }
        render();
        return { health: state.health, worktreeStatus: state.worktreeStatus };
      })();

      inFlightRefresh = runPromise;
      try {
        return await runPromise;
      } finally {
        if (inFlightRefresh === runPromise) {
          inFlightRefresh = null;
          if (queuedRefresh && !state.destroyed) {
            queuedRefresh = false;
            scheduleRefresh(null, 'queued');
          }
        }
      }
    }

    async function runOneClickHandoff() {
      if (state.handoffBusy || !bridge) return null;
      var ctx = resolveCtx();
      var sourceThreadId = (state.health && state.health.threadId) || ctx.threadId;
      if (!sourceThreadId) {
        setError({ code: 'UW_INVALID_INPUT', message: tr('当前尚未选中可交接的会话。', 'No active thread selected for handoff.') });
        return null;
      }
      if (typeof bridge.sessionHandoffPrepare !== 'function' || typeof bridge.sessionHandoffCommit !== 'function') {
        setError({ code: 'BRIDGE_UNAVAILABLE', message: tr('交接通道不可用。', 'Handoff bridge unavailable.') });
        return null;
      }
      state.handoffBusy = true;
      clearError();
      render();
      try {
        var prep = await bridge.sessionHandoffPrepare({
          spaceId: ctx.spaceId,
          sourceThreadId: sourceThreadId,
          ...(state.health && Number.isSafeInteger(state.health.controlEpoch) ? { expectedControlEpoch: state.health.controlEpoch } : {})
        });
        if (!prep || prep.ok !== true || !prep.transaction) {
          setError(prep, tr('整理交接草稿失败', 'Failed to prepare handoff'));
          return prep;
        }
        var committed = await bridge.sessionHandoffCommit({
          spaceId: ctx.spaceId,
          transactionId: prep.transaction.id,
          autoDraft: true
        });
        if (!committed || committed.ok !== true) {
          await refresh(ctx);
          setError(committed, tr('提交交接并开新对话失败', 'Failed to commit handoff'));
          return committed;
        }
        onToast(tr('已整理交接并开启新对话', 'Handoff committed to new conversation'));
        await refresh(ctx);
        if (committed.targetThread && committed.targetThread.id) {
          onNavigateThread({
            spaceId: ctx.spaceId,
            threadId: committed.targetThread.id,
            sourceThreadId: sourceThreadId,
            direction: 'target'
          });
        }
        return committed;
      } catch (err) {
        setError(err, tr('一键交接失败', 'Handoff failed'));
        return null;
      } finally {
        state.handoffBusy = false;
        render();
      }
    }

    async function runRecoverHandoff(txId) {
      if (state.handoffBusy || !bridge || typeof bridge.sessionHandoffRecover !== 'function') return null;
      var ctx = resolveCtx();
      state.handoffBusy = true;
      clearError();
      render();
      try {
        var res = await bridge.sessionHandoffRecover({
          spaceId: ctx.spaceId,
          ...(txId ? { transactionId: txId } : {}),
          autoCommit: true
        });
        if (!res || res.ok !== true) {
          setError(res, tr('恢复交接失败', 'Failed to recover handoff'));
          return res;
        }
        onToast(tr('已核查并恢复交接状态', 'Handoff recovery processed'));
        await refresh(ctx);
        if (res.activeDriverThreadId) {
          onNavigateThread({ spaceId: ctx.spaceId, threadId: res.activeDriverThreadId, direction: 'target' });
        }
        return res;
      } catch (err) {
        setError(err, tr('恢复交接异常', 'Recover handoff error'));
        return null;
      } finally {
        state.handoffBusy = false;
        render();
      }
    }

    async function runCancelHandoff(txId) {
      if (state.handoffBusy || !bridge || typeof bridge.sessionHandoffCancel !== 'function' || !txId) return null;
      var ctx = resolveCtx();
      state.handoffBusy = true;
      clearError();
      render();
      try {
        var res = await bridge.sessionHandoffCancel({ spaceId: ctx.spaceId, transactionId: txId });
        if (!res || res.ok !== true) {
          setError(res, tr('取消交接失败', 'Failed to cancel handoff'));
          return res;
        }
        onToast(tr('已取消未完成的交接事务', 'Pending handoff canceled'));
        await refresh(ctx);
        return res;
      } catch (err) {
        setError(err, tr('取消交接异常', 'Cancel handoff error'));
        return null;
      } finally {
        state.handoffBusy = false;
        render();
      }
    }

    async function requestAdvice(customQuestion) {
      if (state.adviceBusy || !bridge || typeof bridge.sessionAdviceRequest !== 'function') return null;
      var ctx = resolveCtx();
      var threadId = (state.health && state.health.threadId) || ctx.threadId;
      if (!threadId) {
        setError({ code: 'UW_INVALID_INPUT', message: tr('当前尚未打开可咨询的会话记录。', 'Open a conversation thread first to request advice.') });
        return null;
      }
      state.adviceOpen = true;
      state.adviceBusy = true;
      clearError();
      render();
      try {
        var question = typeof customQuestion === 'string' ? customQuestion : state.adviceQuestion;
        var res = await bridge.sessionAdviceRequest({
          spaceId: ctx.spaceId,
          threadId: threadId,
          ...(state.adviceBotId ? { advisorBotId: state.adviceBotId } : {}),
          ...(question && question.trim() ? { question: question.trim() } : {})
        });
        if (!res || res.ok !== true) {
          setError(res, tr('请贾维斯看一眼失败', 'Sidecar advice failed'));
          return res;
        }
        state.adviceResult = res;
        render();
        return res;
      } catch (err) {
        setError(err, tr('获取只读建议失败', 'Failed to get read-only advice'));
        return null;
      } finally {
        state.adviceBusy = false;
        render();
      }
    }

    async function acceptWorktree(lease, actionName) {
      if (!bridge || typeof bridge.worktreeL1Accept !== 'function' || !lease) return null;
      var ctx = resolveCtx();
      state.worktreeBusyId = lease.id;
      clearError();
      render();
      try {
        var res = await bridge.worktreeL1Accept({
          spaceId: 'personal',
          projectId: lease.projectId || ctx.projectId,
          taskId: lease.taskId,
          leaseId: lease.id,
          action: actionName || 'continue_local',
          humanConfirmed: true,
          requestedAutonomyLevel: 'L1',
          expectedRevision: lease.revision,
          ...(Number.isSafeInteger(lease.controlEpoch) ? { expectedControlEpoch: lease.controlEpoch } : {})
        });
        if (!res || res.ok !== true) {
          setError(res, tr('采纳 L1 交付未完成', 'Accepting L1 delivery failed'));
          return res;
        }
        onToast(tr('已人工确认采纳 L1 交付', 'L1 delivery accepted'));
        await refresh(ctx);
        return res;
      } catch (err) {
        setError(err, tr('采纳 L1 交付失败', 'Accept L1 failed'));
        return null;
      } finally {
        state.worktreeBusyId = '';
        render();
      }
    }

    async function inspectWorktree(lease) {
      if (!bridge || typeof bridge.worktreeL1Status !== 'function' || !lease) return null;
      state.inspectedLeaseId = state.inspectedLeaseId === lease.id ? '' : lease.id;
      clearError();
      render();
      if (state.inspectedLeaseId !== lease.id) return null;
      try {
        var res = await bridge.worktreeL1Status({
          spaceId: 'personal',
          projectId: lease.projectId || undefined,
          leaseId: lease.id,
          reveal: true
        });
        if (!res || res.ok !== true) {
          setError(res, tr('查看隔离现场失败', 'Failed to inspect isolated worktree'));
          return res;
        }
        if (res.revealed) onToast(tr('已在本地打开隔离工作树目录', 'Opened isolated worktree folder'));
        return res;
      } catch (err) {
        setError(err, tr('查看隔离现场失败', 'Inspect worktree failed'));
        return null;
      }
    }

    async function discardWorktree(lease) {
      if (!bridge || typeof bridge.worktreeL1Discard !== 'function' || !lease) return null;
      var ctx = resolveCtx();
      state.worktreeBusyId = lease.id;
      clearError();
      render();
      try {
        var res = await bridge.worktreeL1Discard({
          spaceId: 'personal',
          projectId: lease.projectId || ctx.projectId,
          taskId: lease.taskId,
          leaseId: lease.id,
          humanConfirmed: true,
          requestedAutonomyLevel: 'L1',
          expectedRevision: lease.revision,
          ...(Number.isSafeInteger(lease.controlEpoch) ? { expectedControlEpoch: lease.controlEpoch } : {}),
          reason: 'human_discarded'
        });
        if (!res || res.ok !== true) {
          setError(res, tr('废弃 L1 隔离现场失败', 'Discarding L1 worktree failed'));
          return res;
        }
        onToast(tr('已释放隔离分支与工作树', 'Isolated worktree discarded'));
        await refresh(ctx);
        return res;
      } catch (err) {
        setError(err, tr('废弃 L1 隔离现场失败', 'Discard L1 failed'));
        return null;
      } finally {
        state.worktreeBusyId = '';
        render();
      }
    }

    async function dispatchWorktreeL1() {
      if (state.dispatchBusy || !bridge || typeof bridge.worktreeL1Dispatch !== 'function') return null;
      var ctx = resolveCtx();
      if (!ctx.projectId) {
        setError({ code: 'PW_PROJECT_ROOT_REQUIRED', message: tr('请先在左侧打开已绑定目录的个人工程。', 'Select a personal project with a bound folder first.') });
        return null;
      }
      var goalText = str(state.dispatchGoal).trim();
      if (!goalText) {
        setError({ code: 'UW_INVALID_INPUT', message: tr('请输入要在隔离工作树中执行的任务目标。', 'Enter a task goal for the isolated L1 worktree.') });
        return null;
      }
      state.dispatchBusy = true;
      clearError();
      render();
      try {
        var res = await bridge.worktreeL1Dispatch({
          spaceId: 'personal',
          projectId: ctx.projectId,
          ...(ctx.botId ? { workerBotId: ctx.botId } : {}),
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
          goal: goalText,
          prompt: goalText,
          requestedAutonomyLevel: 'L1'
        });
        if (!res || res.ok !== true) {
          setError(res, tr('L1 隔离执行未完成', 'L1 isolated dispatch failed'));
          return res;
        }
        state.dispatchGoal = '';
        state.dispatchOpen = false;
        onToast(tr('L1 隔离执行已完成，等待你人工确认', 'L1 delivery ready for your confirmation'));
        await refresh(ctx);
        return res;
      } catch (err) {
        setError(err, tr('发起 L1 隔离执行失败', 'L1 dispatch error'));
        return null;
      } finally {
        state.dispatchBusy = false;
        render();
      }
    }

    function handleSolutionAction(action) {
      if (!action) return;
      var ctx = resolveCtx();
      if (action === 'refresh-health' || action === 'refresh-worktree') {
        void refresh(ctx);
      } else if (action === 'jump-target' && state.health && state.health.handoffTargetThreadId) {
        onNavigateThread({ spaceId: ctx.spaceId, threadId: state.health.handoffTargetThreadId, direction: 'target' });
      } else if (action === 'session-advice:request') {
        void requestAdvice();
      } else if (action === 'open-settings-model') {
        onOpenSettings('model');
      } else if (action === 'open-create-bot') {
        onOpenCreateBot();
      } else if (action === 'inspect-worktree') {
        var list = (state.worktreeStatus && state.worktreeStatus.deliveries) || [];
        var target = list.find(function (d) { return d && d.lease && d.lease.status === 'quarantined'; }) || list[0];
        if (target && target.lease) void inspectWorktree(target.lease);
      } else if (action === 'discard-worktree') {
        var list2 = (state.worktreeStatus && state.worktreeStatus.deliveries) || [];
        var target2 = list2.find(function (d) { return d && d.lease && d.lease.status === 'quarantined'; }) || list2[0];
        if (target2 && target2.lease) void discardWorktree(target2.lease);
      }
    }

    function renderErrorBox(err) {
      if (!err) return null;
      var box = el(doc, 'section', 'ob-sh-error-box');
      box.setAttribute('role', 'alert');
      box.appendChild(el(doc, 'p', 'ob-sh-error-title', err.message));
      var list = el(doc, 'ol', 'ob-sh-solutions');
      (err.solutions || []).forEach(function (sol) {
        var li = el(doc, 'li');
        var row = el(doc, 'div', 'ob-sh-solution-item');
        var copy = el(doc, 'span', '', str(sol.title) + (sol.detail ? '：' + str(sol.detail) : ''));
        row.appendChild(copy);
        if (sol.action) {
          var actBtn = el(doc, 'button', 'ob-sh-btn link', tr('去处理', 'Resolve'));
          actBtn.type = 'button';
          actBtn.dataset.shSolutionAction = sol.action;
          actBtn.addEventListener('click', function () { handleSolutionAction(sol.action); });
          row.appendChild(actBtn);
        }
        li.appendChild(row);
        list.appendChild(li);
      });
      box.appendChild(list);
      return box;
    }

    function renderAdviceSection(ctx) {
      if (!state.adviceOpen && !state.adviceResult) return null;
      var card = el(doc, 'section', 'ob-sh-card');
      card.setAttribute('aria-label', tr('贾维斯只读建议', 'Jarvis read-only advice'));

      var head = el(doc, 'div', 'ob-sh-card-head');
      head.appendChild(el(doc, 'h4', 'ob-sh-card-title', tr('请贾维斯看一眼（只读建议）', 'Jarvis read-only sidecar advice')));
      head.appendChild(el(doc, 'span', 'ob-sh-pill', tr('只读 · 无工具无写入', 'Read-only · No tools or writes')));
      card.appendChild(head);

      var form = el(doc, 'div', 'ob-sh-advice-form');
      var input = el(doc, 'input', 'ob-sh-input');
      input.type = 'text';
      input.value = state.adviceQuestion;
      input.placeholder = tr('可选：想重点请贾维斯判断的问题（留空直接总结推进建议）', 'Optional focus question for Jarvis…');
      input.setAttribute('aria-label', tr('只读建议问题', 'Read-only advice question'));
      input.addEventListener('input', function () { state.adviceQuestion = input.value; });
      form.appendChild(input);

      var submitBtn = el(doc, 'button', 'ob-sh-btn primary',
        state.adviceBusy ? tr('正在分析…', 'Reviewing…') : tr('获取只读建议', 'Ask Jarvis'));
      submitBtn.type = 'button';
      submitBtn.disabled = state.adviceBusy;
      submitBtn.dataset.shAction = 'request-advice';
      submitBtn.addEventListener('click', function () { void requestAdvice(input.value); });
      form.appendChild(submitBtn);

      var closeBtn = el(doc, 'button', 'ob-sh-btn', tr('收起', 'Hide'));
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', function () { state.adviceOpen = false; render(); });
      form.appendChild(closeBtn);
      card.appendChild(form);

      if (state.adviceResult && state.adviceResult.advice) {
        var advice = state.adviceResult.advice;
        var metaText = tr('顾问：', 'Advisor: ') + str(advice.advisorBotId || 'jarvis');
        if (advice.inputRedactions > 0) {
          metaText += ' · ' + tr('已自动脱敏 ' + advice.inputRedactions + ' 处敏感片段', advice.inputRedactions + ' secret(s) redacted');
        }
        card.appendChild(el(doc, 'div', 'ob-sh-usage-line', metaText));
        card.appendChild(el(doc, 'pre', 'ob-sh-excerpt', str(advice.text)));
      }
      return card;
    }

    function renderWorktreeSection(ctx) {
      var deliveries = (state.worktreeStatus && Array.isArray(state.worktreeStatus.deliveries))
        ? state.worktreeStatus.deliveries : [];
      if (!deliveries.length && !state.dispatchOpen) return null;

      var wrap = el(doc, 'div', 'ob-sh-worktree-list');
      if (state.dispatchOpen) {
        var dCard = el(doc, 'section', 'ob-sh-card');
        var dHead = el(doc, 'div', 'ob-sh-card-head');
        dHead.appendChild(el(doc, 'h4', 'ob-sh-card-title', tr('发起个人 L1 隔离编码执行', 'Start isolated personal L1 task')));
        dHead.appendChild(el(doc, 'span', 'ob-sh-pill', tr('L1 人工确认 · 独立 worktree', 'L1 confirm · Isolated worktree')));
        dCard.appendChild(dHead);

        var dForm = el(doc, 'div', 'ob-sh-advice-form');
        var dInput = el(doc, 'input', 'ob-sh-input');
        dInput.type = 'text';
        dInput.value = state.dispatchGoal;
        dInput.placeholder = tr('输入需要在隔离 git worktree 分支中执行的任务目标…', 'Goal to execute inside an isolated git worktree branch…');
        dInput.addEventListener('input', function () { state.dispatchGoal = dInput.value; });
        dForm.appendChild(dInput);

        var runBtn = el(doc, 'button', 'ob-sh-btn primary',
          state.dispatchBusy ? tr('执行中…', 'Running…') : tr('在隔离 worktree 执行', 'Run in worktree'));
        runBtn.type = 'button';
        runBtn.disabled = state.dispatchBusy;
        runBtn.dataset.shAction = 'worktree-dispatch';
        runBtn.addEventListener('click', function () { void dispatchWorktreeL1(); });
        dForm.appendChild(runBtn);
        dCard.appendChild(dForm);
        wrap.appendChild(dCard);
      }

      deliveries.forEach(function (delivery) {
        var lease = delivery && delivery.lease;
        if (!lease) return;
        var isBusy = state.worktreeBusyId === lease.id;
        var isQuarantined = lease.status === 'quarantined';
        var isReleased = lease.status === 'released';
        var card = el(doc, 'section', 'ob-sh-card');
        if (isQuarantined) card.dataset.tone = 'quarantined';
        card.dataset.leaseId = lease.id;

        var head = el(doc, 'div', 'ob-sh-card-head');
        head.appendChild(el(doc, 'h4', 'ob-sh-card-title',
          (delivery.task && delivery.task.goal) ? str(delivery.task.goal) : tr('个人 L1 隔离 worktree 交付', 'Personal L1 worktree delivery')));
        var statusPill = el(doc, 'span', 'ob-sh-pill', leaseStatusLabel(lease.status));
        statusPill.dataset.tone = leaseStatusTone(lease.status);
        head.appendChild(statusPill);
        card.appendChild(head);

        var grid = el(doc, 'div', 'ob-sh-meta-grid');
        var addMeta = function (label, val, mono) {
          var item = el(doc, 'div', 'ob-sh-meta-item');
          item.appendChild(el(doc, 'span', 'ob-sh-meta-label', label));
          item.appendChild(el(doc, 'span', 'ob-sh-meta-value' + (mono ? ' ob-sh-mono' : ''), str(val, tr('未知', 'Unknown'))));
          grid.appendChild(item);
        };
        addMeta(tr('隔离分支', 'Isolated branch'), lease.branch, true);
        addMeta(tr('隔离目录', 'Worktree folder'), lease.worktreeDisplayPath || lease.worktreePath, true);

        var verifier = delivery.verifierReceipt;
        if (verifier) {
          var vPassed = verifier.passed === true || verifier.ok === true || verifier.verifierOk === true;
          var vFailed = !vPassed && (verifier.passed === false || verifier.ok === false || verifier.verifierOk === false);
          var vLabel = vPassed
            ? tr('通过', 'Passed')
            : (vFailed ? tr('未通过', 'Failed') : tr('待核查', 'Pending'));
          var diff = verifier.diffStats;
          var diffText = diff
            ? tr(' · 改动 ' + (diff.filesChanged || 0) + ' 文件 (+' + (diff.insertions || 0) + '/-' + (diff.deletions || 0) + ')',
                ' · ' + (diff.filesChanged || 0) + ' file(s) (+' + (diff.insertions || 0) + '/-' + (diff.deletions || 0) + ')')
            : '';
          var touchedNote = verifier.touchedExistingTests
            ? tr(' · ⚠ 触及既有测试文件', ' · ⚠ Touched existing tests')
            : '';
          addMeta(tr('独立测试回执', 'Verifier receipt'), vLabel + diffText + touchedNote, false);
        } else {
          addMeta(tr('独立测试回执', 'Verifier receipt'), tr('暂无回执', 'No receipt yet'), false);
        }

        var reviewer = delivery.reviewerReceipt;
        if (reviewer) {
          var rText = str(reviewer.decision || reviewer.status || tr('待审阅', 'Pending'))
            + (reviewer.reason ? ' · ' + str(reviewer.reason) : '');
          addMeta(tr('贾维斯证据摘要', 'Jarvis evidence'), rText, false);
        } else {
          addMeta(tr('贾维斯证据摘要', 'Jarvis evidence'), tr('等待独立审阅', 'Pending review'), false);
        }
        card.appendChild(grid);

        if (isQuarantined) {
          var qNote = el(doc, 'div', 'ob-sh-excerpt',
            tr('结果未知，已隔离保留分支与目录，未自动重试或删除。原因：',
              'Outcome unknown; branch and worktree preserved without auto-retry or deletion. Reason: ')
            + str(lease.outcomeUnknownReason, tr('执行中断', 'Execution interrupted')));
          card.appendChild(qNote);
        } else if (state.inspectedLeaseId === lease.id && verifier) {
          var checkLines = Array.isArray(verifier.checks) && verifier.checks.length
            ? verifier.checks.map(function (c) {
                var cOk = c.passed === true || c.ok === true;
                return '[' + (cOk ? 'PASS' : 'FAIL') + ' exit=' + str(c.exitCode, '?') + '] '
                  + str(c.label || c.title || c.id) + (c.outputExcerpt ? '\n' + c.outputExcerpt : '');
              }).join('\n---\n')
            : str(verifier.logSummary, '');
          if (checkLines) card.appendChild(el(doc, 'pre', 'ob-sh-excerpt', checkLines));
        }

        var actions = el(doc, 'div', 'ob-sh-actions');
        var acceptBtn = el(doc, 'button', 'ob-sh-btn primary',
          isBusy ? tr('处理中…', 'Working…') : tr('采纳', 'Accept'));
        acceptBtn.type = 'button';
        acceptBtn.dataset.shAction = 'worktree-accept';
        acceptBtn.dataset.leaseId = lease.id;
        acceptBtn.disabled = isBusy || isQuarantined || isReleased || lease.status === 'active';
        acceptBtn.addEventListener('click', function () { void acceptWorktree(lease, 'continue_local'); });
        actions.appendChild(acceptBtn);

        var inspectBtn = el(doc, 'button', 'ob-sh-btn', tr('查看现场', 'Inspect scene'));
        inspectBtn.type = 'button';
        inspectBtn.dataset.shAction = 'worktree-inspect';
        inspectBtn.dataset.leaseId = lease.id;
        inspectBtn.disabled = isBusy;
        inspectBtn.addEventListener('click', function () { void inspectWorktree(lease); });
        actions.appendChild(inspectBtn);

        var discardBtn = el(doc, 'button', 'ob-sh-btn danger', tr('废弃', 'Discard'));
        discardBtn.type = 'button';
        discardBtn.dataset.shAction = 'worktree-discard';
        discardBtn.dataset.leaseId = lease.id;
        discardBtn.disabled = isBusy || isReleased;
        discardBtn.addEventListener('click', function () { void discardWorktree(lease); });
        actions.appendChild(discardBtn);

        card.appendChild(actions);
        wrap.appendChild(card);
      });
      return wrap;
    }

    function render() {
      if (state.destroyed || !mountNode || !doc) return;
      mountNode.replaceChildren();
      var ctx = resolveCtx();
      var health = state.health;
      var deliveries = (state.worktreeStatus && Array.isArray(state.worktreeStatus.deliveries))
        ? state.worktreeStatus.deliveries : [];

      var hasPendingHandoff = Boolean(health && health.activeHandoff && health.activeHandoff.status !== 'committed' && health.activeHandoff.status !== 'canceled');
      var hasJump = Boolean(health && (health.handoffTargetThreadId || health.continuedFromThreadId));
      var showBar = Boolean(
        (health && health.hasThread !== false) ||
        deliveries.length > 0 ||
        state.adviceOpen ||
        state.adviceResult ||
        state.dispatchOpen ||
        state.error
      );
      if (!showBar && !ctx.projectId) {
        mountNode.hidden = true;
        return;
      }
      mountNode.hidden = false;
      mountNode.className = 'ob-sh-root';

      var bar = el(doc, 'div', 'ob-sh-bar');
      var level = health ? str(health.level, 'ok') : 'ok';
      bar.dataset.level = level;

      var mainCopy = el(doc, 'div', 'ob-sh-bar-main');
      if (health && health.hasThread !== false) {
        var count = Number.isSafeInteger(health.compactionCount) ? health.compactionCount : 0;
        if (count >= RECOMMEND_THRESHOLD) {
          var recPill = el(doc, 'span', 'ob-sh-pill', tr('已压缩 ' + count + ' 次 · 建议交接', 'Compacted ' + count + 'x · Handoff recommended'));
          recPill.dataset.tone = 'warn';
          mainCopy.appendChild(recPill);
          mainCopy.appendChild(el(doc, 'span', 'ob-sh-text',
            tr('上下文经历多次压缩，建议整理交接并开新对话以保持准确性。', 'Context has compacted repeatedly. Hand off to a fresh conversation to stay sharp.')));
        } else if (count >= WARN_THRESHOLD) {
          var warnPill = el(doc, 'span', 'ob-sh-pill', tr('已压缩 ' + count + ' 次', 'Compacted ' + count + 'x'));
          warnPill.dataset.tone = 'warn';
          mainCopy.appendChild(warnPill);
          mainCopy.appendChild(el(doc, 'span', 'ob-sh-text',
            tr('上下文正在变长，可在阶段收口时整理交接。', 'Context is growing long. Consider handing off at a natural checkpoint.')));
        } else {
          mainCopy.appendChild(el(doc, 'span', 'ob-sh-pill', tr('会话健康', 'Session healthy')));
        }
        var usageInfo = formatUsageSummary(health);
        mainCopy.appendChild(el(doc, 'span', 'ob-sh-usage-line', usageInfo.label));
      } else {
        mainCopy.appendChild(el(doc, 'span', 'ob-sh-pill', tr('监督与工作区状态', 'Session & L1 workspace')));
      }
      bar.appendChild(mainCopy);

      var actions = el(doc, 'div', 'ob-sh-actions');
      if (health && health.hasThread !== false) {
        if (health.handoffTargetThreadId) {
          var jumpTargetBtn = el(doc, 'button', 'ob-sh-btn link', tr('前往新对话', 'Open new thread'));
          jumpTargetBtn.type = 'button';
          jumpTargetBtn.dataset.shAction = 'jump-target';
          jumpTargetBtn.addEventListener('click', function () {
            onNavigateThread({ spaceId: ctx.spaceId, threadId: health.handoffTargetThreadId, direction: 'target' });
          });
          actions.appendChild(jumpTargetBtn);
        }
        if (health.continuedFromThreadId) {
          var jumpSourceBtn = el(doc, 'button', 'ob-sh-btn link', tr('查看原对话', 'View source thread'));
          jumpSourceBtn.type = 'button';
          jumpSourceBtn.dataset.shAction = 'jump-source';
          jumpSourceBtn.addEventListener('click', function () {
            onNavigateThread({ spaceId: ctx.spaceId, threadId: health.continuedFromThreadId, direction: 'source' });
          });
          actions.appendChild(jumpSourceBtn);
        }
        if (hasPendingHandoff) {
          var recBtn = el(doc, 'button', 'ob-sh-btn primary',
            state.handoffBusy ? tr('恢复中…', 'Recovering…') : tr('继续恢复交接', 'Resume handoff'));
          recBtn.type = 'button';
          recBtn.disabled = state.handoffBusy;
          recBtn.dataset.shAction = 'handoff-recover';
          recBtn.addEventListener('click', function () { void runRecoverHandoff(health.activeHandoff.id); });
          actions.appendChild(recBtn);

          var cancelBtn = el(doc, 'button', 'ob-sh-btn', tr('取消交接', 'Cancel handoff'));
          cancelBtn.type = 'button';
          cancelBtn.disabled = state.handoffBusy;
          cancelBtn.dataset.shAction = 'handoff-cancel';
          cancelBtn.addEventListener('click', function () { void runCancelHandoff(health.activeHandoff.id); });
          actions.appendChild(cancelBtn);
        } else if (!health.handoffTargetThreadId) {
          var handoffBtn = el(doc, 'button', count >= RECOMMEND_THRESHOLD ? 'ob-sh-btn primary' : 'ob-sh-btn',
            state.handoffBusy ? tr('整理交接中…', 'Handing off…') : tr('整理交接并开新对话', 'Summarize & start new chat'));
          handoffBtn.type = 'button';
          handoffBtn.dataset.shAction = 'handoff-new';
          handoffBtn.disabled = state.handoffBusy || !health.canHandoff;
          if (!health.canHandoff && health.handoffBlockedReason) {
            handoffBtn.title = str(health.handoffBlockedReason);
          }
          handoffBtn.addEventListener('click', function () { void runOneClickHandoff(); });
          actions.appendChild(handoffBtn);
        }

        var adviceBtn = el(doc, 'button', 'ob-sh-btn', tr('请贾维斯看一眼', 'Ask Jarvis (read-only)'));
        adviceBtn.type = 'button';
        adviceBtn.dataset.shAction = 'toggle-advice';
        adviceBtn.title = tr('只读建议，不调用工具也不修改文件', 'Read-only advice without tools or file writes');
        adviceBtn.addEventListener('click', function () {
          state.adviceOpen = !state.adviceOpen;
          render();
        });
        actions.appendChild(adviceBtn);
      }

      if (ctx.spaceId === 'personal' && ctx.projectId) {
        var wtToggle = el(doc, 'button', 'ob-sh-btn', tr('L1 隔离执行', 'L1 worktree run'));
        wtToggle.type = 'button';
        wtToggle.dataset.shAction = 'toggle-dispatch';
        wtToggle.addEventListener('click', function () {
          state.dispatchOpen = !state.dispatchOpen;
          render();
        });
        actions.appendChild(wtToggle);
      }

      bar.appendChild(actions);
      mountNode.appendChild(bar);

      if (hasJump && !hasPendingHandoff && health && health.frozen) {
        mountNode.appendChild(el(doc, 'div', 'ob-sh-usage-line',
          tr('原会话已冻结为只读记录，后续执行请在新对话继续。', 'Source conversation is frozen read-only; continue execution in the target thread.')));
      }

      var errNode = renderErrorBox(state.error);
      if (errNode) mountNode.appendChild(errNode);

      var adviceNode = renderAdviceSection(ctx);
      if (adviceNode) mountNode.appendChild(adviceNode);

      var wtNode = renderWorktreeSection(ctx);
      if (wtNode) mountNode.appendChild(wtNode);
    }

    async function syncTraySwitch(checkboxEl, statusEl) {
      if (!checkboxEl || !bridge || typeof bridge.appTrayGet !== 'function') return null;
      try {
        var st = await bridge.appTrayGet();
        if (st && st.ok === true) {
          state.tray = st;
          checkboxEl.checked = st.enabled === true;
          checkboxEl.disabled = false;
          if (statusEl) {
            statusEl.textContent = st.enabled
              ? tr('已开启：关闭窗口时最小化到顶部菜单栏常驻。', 'On: closing the window hides to the menu bar tray.')
              : tr('默认关闭：关闭窗口时按常规方式退出。', 'Off (default): closing the window follows normal quit behavior.');
          }
          return st;
        }
        state.trayError = normalizeErrorPayload(st, tr('读取托盘设置失败', 'Failed to load tray preference'));
        if (statusEl) statusEl.textContent = state.trayError.message;
        return st;
      } catch (err) {
        state.trayError = normalizeErrorPayload(err, tr('读取托盘设置失败', 'Failed to load tray preference'));
        if (statusEl) statusEl.textContent = state.trayError.message;
        return null;
      }
    }

    function bindTraySetting(checkboxEl, statusEl) {
      if (!checkboxEl || trayBound) return;
      trayBound = true;
      checkboxEl.checked = false;
      void syncTraySwitch(checkboxEl, statusEl);
      checkboxEl.addEventListener('change', async function () {
        if (state.trayBusy || !bridge || typeof bridge.appTraySet !== 'function') return;
        var targetVal = checkboxEl.checked === true;
        state.trayBusy = true;
        checkboxEl.disabled = true;
        try {
          var res = await bridge.appTraySet({ enabled: targetVal });
          if (!res || res.ok !== true) {
            checkboxEl.checked = !targetVal;
            var errPayload = normalizeErrorPayload(res, tr('更新托盘常驻设置失败', 'Failed to update tray preference'));
            if (statusEl) {
              statusEl.textContent = errPayload.message + ' · ' + (errPayload.solutions || []).map(function (s) { return s.title; }).join(' / ');
            }
            onToast(errPayload.message);
            return;
          }
          state.tray = res;
          checkboxEl.checked = res.enabled === true;
          if (statusEl) {
            statusEl.textContent = res.enabled
              ? tr('已开启：关闭窗口时最小化到顶部菜单栏常驻。', 'On: closing the window hides to the menu bar tray.')
              : tr('已关闭：恢复默认窗口关闭行为。', 'Off: restored default window close behavior.');
          }
        } catch (err) {
          checkboxEl.checked = !targetVal;
          var fallbackErr = normalizeErrorPayload(err, tr('更新托盘常驻设置失败', 'Failed to update tray preference'));
          if (statusEl) statusEl.textContent = fallbackErr.message;
          onToast(fallbackErr.message);
        } finally {
          state.trayBusy = false;
          checkboxEl.disabled = false;
        }
      });
      if (bridge && typeof bridge.onAppTrayChanged === 'function') {
        unsubs.push(bridge.onAppTrayChanged(function (nextStatus) {
          if (!nextStatus || typeof nextStatus.enabled !== 'boolean') return;
          state.tray = nextStatus;
          checkboxEl.checked = nextStatus.enabled === true;
        }));
      }
    }

    function bindBotScenarioPreset(modalContainer, handlers) {
      if (!modalContainer || modalPresetBound) return;
      modalPresetBound = true;
      handlers = handlers || {};
      var presetBtn = modalContainer.querySelector('#m-preset-project-supervisor') || modalContainer.querySelector('[data-sh-action="apply-supervisor-preset"]');
      var noteEl = modalContainer.querySelector('#m-preset-project-supervisor-note');
      if (!presetBtn) return;
      presetBtn.addEventListener('click', async function () {
        if (!bridge || typeof bridge.supervisorScenarioPreset !== 'function') {
          onToast(tr('场景模板服务不可用', 'Scenario preset service unavailable'));
          return;
        }
        presetBtn.disabled = true;
        try {
          var res = await bridge.supervisorScenarioPreset({});
          if (!res || res.ok !== true || !res.preset) {
            var errPayload = normalizeErrorPayload(res, tr('加载项目监督官模板失败', 'Failed to load Project Supervisor preset'));
            if (noteEl) noteEl.textContent = errPayload.message;
            onToast(errPayload.message);
            return;
          }
          state.presetInfo = res.preset;
          if (typeof handlers.onApply === 'function') handlers.onApply(res.preset);
          if (noteEl) {
            noteEl.textContent = tr('已填入「项目监督官」模板（普通 Bot · 默认只读旁路 + 个人 L1 人工确认，无宿主特权）。',
              'Applied Project Supervisor preset (normal Bot, read-only default + L1 confirmation).');
          }
          onToast(tr('已填入「项目监督官」场景模板', 'Project Supervisor preset applied'));
        } catch (err) {
          var errInfo = normalizeErrorPayload(err, tr('加载模板失败', 'Preset load failed'));
          if (noteEl) noteEl.textContent = errInfo.message;
          onToast(errInfo.message);
        } finally {
          presetBtn.disabled = false;
        }
      });
    }

    if (bridge) {
      if (typeof bridge.onSessionHealthChanged === 'function') {
        unsubs.push(bridge.onSessionHealthChanged(function (payload) { scheduleRefresh(payload, 'session-health'); }));
      }
      if (typeof bridge.onWorktreeL1Changed === 'function') {
        unsubs.push(bridge.onWorktreeL1Changed(function (payload) { scheduleRefresh(payload, 'worktree-l1'); }));
      }
      if (typeof bridge.onUnifiedWorkspaceChanged === 'function') {
        unsubs.push(bridge.onUnifiedWorkspaceChanged(function (payload) { scheduleRefresh(payload, 'unified-workspace'); }));
      }
      if (typeof bridge.onProjectWatchChanged === 'function') {
        unsubs.push(bridge.onProjectWatchChanged(function (payload) { scheduleRefresh(payload, 'project-watch'); }));
      }
    }

    function destroy() {
      state.destroyed = true;
      cancelScheduledRefresh();
      unsubs.forEach(function (fn) { try { fn(); } catch (_) {} });
      unsubs = [];
      if (mountNode) mountNode.replaceChildren();
    }

    var controller = {
      refresh: refresh,
      syncContext: syncContext,
      render: render,
      runOneClickHandoff: runOneClickHandoff,
      runRecoverHandoff: runRecoverHandoff,
      runCancelHandoff: runCancelHandoff,
      requestAdvice: requestAdvice,
      acceptWorktree: acceptWorktree,
      inspectWorktree: inspectWorktree,
      discardWorktree: discardWorktree,
      dispatchWorktreeL1: dispatchWorktreeL1,
      bindTraySetting: bindTraySetting,
      bindBotScenarioPreset: bindBotScenarioPreset,
      getState: function () { return state; },
      destroy: destroy
    };
    activeController = controller;
    return controller;
  }

  root.OpenBotSessionHealth = {
    WARN_THRESHOLD: WARN_THRESHOLD,
    RECOMMEND_THRESHOLD: RECOMMEND_THRESHOLD,
    create: create,
    init: function (options) { return create(options); },
    getController: function () { return activeController; },
    formatUsageSummary: formatUsageSummary,
    normalizeErrorPayload: normalizeErrorPayload
  };
})(typeof window !== 'undefined' ? window : globalThis);
