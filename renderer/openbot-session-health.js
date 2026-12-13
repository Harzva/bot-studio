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

  function goalStatusLabel(status) {
    var labels = {
      running: tr('正在执行', 'Running'),
      checking: tr('正在核查证据', 'Checking evidence'),
      reviewing: tr('正在只读复核', 'Reviewing'),
      awaiting_review: tr('待人工采纳', 'Awaiting acceptance'),
      needs_user: tr('需要你处理', 'Needs your input'),
      stopping: tr('正在停止', 'Stopping'),
      stopped: tr('已停止', 'Stopped'),
      unknown: tr('结果待核查', 'Outcome unconfirmed'),
      accepted: tr('已采纳', 'Accepted')
    };
    return Object.hasOwn(labels, status) ? labels[status] : labels.unknown;
  }

  function goalWorkerKindLabel(kind) {
    if (kind === 'codex') return 'Codex';
    if (kind === 'dsh') return 'DSH';
    return '';
  }

  function goalEvidenceLabel(evidence) {
    var labels = {
      passed: tr('通过', 'Passed'), failed: tr('未通过', 'Failed'), unknown: tr('待核查', 'Unconfirmed'),
      unverifiable: tr('无法核验', 'Could not verify')
    };
    var label = Object.hasOwn(labels, evidence.status) ? labels[evidence.status] : labels.unknown;
    return label + (evidence.path ? ' · ' + evidence.path : '');
  }

  function create(options) {
    options = options || {};
    var doc = options.document || root.document;
    var bridge = options.bridge || root.grokbot || null;
    var mountNode = options.mount || null;
    var goalStatusRegion = options.goalStatusRegion || null;
    var getContext = typeof options.getContext === 'function'
      ? options.getContext
      : function () { return { spaceId: 'personal', threadId: null, projectId: null, botId: null }; };
    var onNavigateThread = typeof options.onNavigateThread === 'function' ? options.onNavigateThread : function () {};
    var onToast = typeof options.onToast === 'function' ? options.onToast : function () {};
    var onOpenSettings = typeof options.onOpenSettings === 'function' ? options.onOpenSettings : function () {};
    var onOpenCreateBot = typeof options.onOpenCreateBot === 'function' ? options.onOpenCreateBot : function () {};
    var onDelegateError = typeof options.onDelegateError === 'function' ? options.onDelegateError : null;
    var onCopyError = typeof options.onCopyError === 'function' ? options.onCopyError : null;

    var state = {
      contextKey: '',
      health: null,
      healthError: null,
      worktreeStatus: null,
      worktreeReadFailed: false,
      detailsOpen: false,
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
      goalDraft: null,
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
    var pendingGoalActions = new Set();
    var announcedGoalStates = new Map();

    function resolveCtx() {
      var ctx = null;
      try { ctx = getContext(); } catch (_) { ctx = null; }
      ctx = ctx && typeof ctx === 'object' ? ctx : {};
      return {
        spaceId: str(ctx.spaceId, 'personal') || 'personal',
        scopeRevision: Number.isSafeInteger(ctx.scopeRevision) ? ctx.scopeRevision : 0,
        threadId: ctx.threadId ? String(ctx.threadId) : null,
        projectId: ctx.projectId ? String(ctx.projectId) : null,
        botId: ctx.botId ? String(ctx.botId) : null,
        bots: Array.isArray(ctx.bots) ? ctx.bots : []
      };
    }

    function computeContextKey(ctx) {
      return [ctx.spaceId, ctx.scopeRevision, ctx.threadId || '', ctx.projectId || '', ctx.botId || ''].join('|');
    }

    function isCurrentContext(ctx) {
      return !state.destroyed && computeContextKey(ctx) === computeContextKey(resolveCtx());
    }

    // The active Bot may stay the same while its underlying thread changes.
    // Invalidate outstanding callbacks even across an A → B → A round trip.
    var sessionRevision = 0;
    var personalSectionRevision = -1;
    function resetSessionActions() {
      sessionRevision++;
      state.detailsOpen = false;
      state.adviceOpen = false;
      state.adviceQuestion = '';
      state.adviceBotId = '';
      state.adviceResult = null;
      state.adviceBusy = false;
      state.handoffBusy = false;
    }

    function ownsSession(ctx, revision) {
      return revision === sessionRevision && isCurrentContext(ctx) && state.contextKey === computeContextKey(ctx);
    }

    function hasPersonalDetails() {
      var ctx = resolveCtx();
      return Boolean(!state.destroyed && mountNode && ctx.spaceId === 'personal' && ctx.botId &&
        !ctx.threadId && !ctx.projectId && state.contextKey === computeContextKey(ctx) &&
        state.health?.threadId && state.health.hasThread !== false &&
        typeof options.canOpenDetails === 'function' && options.canOpenDetails());
    }

    function openPersonalDetails() {
      if (!hasPersonalDetails()) return false;
      state.detailsOpen = true;
      if (!state.adviceBusy) state.adviceOpen = false;
      render();
      var bar = mountNode.querySelector('.ob-sh-bar') || mountNode.querySelector('.ob-sh-advice-form');
      if (bar) {
        bar.tabIndex = -1;
        bar.focus?.({ preventScroll: true });
      }
      return !mountNode.hidden;
    }

    function closePersonalDetails() {
      if (mountNode?.dataset.personalDetails !== 'true' || !state.detailsOpen) return;
      state.detailsOpen = false;
      state.adviceOpen = false;
      render();
      options.onDetailsClose?.();
    }

    function goalSupervisors() {
      var list = state.worktreeStatus?.goalSupervisors;
      return Array.isArray(list) ? list : [];
    }

    function goalWorkers(ctx) {
      var list = state.worktreeStatus?.goalWorkers;
      if (Array.isArray(list)) return list.filter(function (bot) { return bot?.id && goalWorkerKindLabel(bot.kind); });
      return ctx.bots.filter(function (bot) {
        return bot && bot.id && !bot.nodeHostId && !['node', 'remote'].includes(bot.executionLocation) &&
          !bot.orgSpaceId && !bot.spaceId && !bot.instanceId && !bot.workspaceInstanceId &&
          bot.agent?.id === 'codex' && bot.agent.transport === 'appserver';
      });
    }

    function goalReviewLabel(ctx, review) {
      var labels = {
        complete: tr('建议采纳', 'Acceptance recommended'),
        continue: tr('建议再执行一轮', 'Another round recommended'),
        needs_user: tr('需要你核查', 'Needs your review')
      };
      var label = Object.hasOwn(labels, review.status) ? labels[review.status] : tr('待审阅', 'Pending');
      if (review.reason) label += ' · ' + review.reason;
      var reviewer = ctx.bots.find(function (bot) { return bot?.id === review.reviewerId; });
      return review.reviewerId ? (reviewer?.name || review.reviewerId) + ' · ' + label : label;
    }

    function worktreeDeliveries(ctx) {
      if (state.contextKey !== computeContextKey(ctx)) return [];
      var list = state.worktreeStatus?.deliveries;
      return Array.isArray(list) ? list.filter(function (delivery) {
        if (!delivery?.goalSupervision) return true;
        return ctx.projectId ? delivery.lease?.projectId === ctx.projectId
          : !!ctx.threadId && delivery.lease?.threadId === ctx.threadId;
      }) : [];
    }

    function announceGoalChanges(ctx) {
      if (!goalStatusRegion) return;
      var next = new Map();
      var messages = [];
      worktreeDeliveries(ctx).forEach(function (delivery) {
        var goal = delivery?.goalSupervision;
        if (!goal || !delivery.lease) return;
        var autoRepairUsed = goal.autoRepairUsed === true;
        var key = goal.status + ':' + goal.round + ':' + autoRepairUsed;
        var previous = announcedGoalStates.get(delivery.lease.id);
        next.set(delivery.lease.id, key);
        if (previous !== key) {
          var message = str(delivery.task?.goal, tr('目标监督', 'Goal supervision')) + ' · ' + goalStatusLabel(goal.status);
          if (autoRepairUsed && !previous?.endsWith(':true')) {
            message += ' · ' + tr('已使用自动修复额度', 'Automatic repair allowance used');
          }
          messages.push(message);
        }
      });
      announcedGoalStates = next;
      if (messages.length) goalStatusRegion.textContent = messages.join(' / ');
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

    function setGoalError(err, fallbackMsg, leaseId) {
      state.error = normalizeErrorPayload(err, fallbackMsg);
      state.error.leaseId = leaseId;
      state.error.solutions = [
        { title: tr('刷新目标进度，核对原请求', 'Refresh goal status and check the original request'), action: 'refresh-worktree' },
        { title: leaseId ? tr('查看当前隔离现场', 'Inspect this isolated worktree')
          : tr('核对执行 Bot 的账号或更换执行 Bot', 'Check the worker account or select another worker'),
          action: leaseId ? 'inspect-worktree' : 'open-settings-model' }
      ];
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
      if (!isCurrentContext(ctx)) return null;
      var key = computeContextKey(ctx);
      var seq = ++refreshSeq;
      if (state.contextKey !== key) {
        resetSessionActions();
        state.contextKey = key;
        state.health = null;
        state.healthError = null;
        clearError();
        state.worktreeStatus = null;
        state.worktreeReadFailed = false;
        if (state.goalDraft) {
          state.goalDraft = null;
          state.dispatchOpen = false;
          state.dispatchGoal = '';
        }
        announcedGoalStates.clear();
        if (goalStatusRegion) goalStatusRegion.textContent = '';
        render();
      }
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
              scopeRevision: ctx.scopeRevision,
              ...(ctx.projectId ? { projectId: ctx.projectId } : {})
            }).catch(function (err) { return { ok: false, message: err && err.message }; })
          : Promise.resolve(null);

        var results = await Promise.all([healthPromise, worktreePromise]);
        if (!isCurrentContext(ctx) || seq !== refreshSeq) return null;

        var healthRes = results[0];
        var nextHealth = healthRes?.ok === true ? healthRes : null;
        if (state.health?.threadId && state.health.threadId !== nextHealth?.threadId) {
          resetSessionActions();
          if (!ctx.projectId && !ctx.threadId) clearError();
        }
        state.health = nextHealth;
        state.healthError = healthRes?.ok === false && ctx.threadId
          ? normalizeErrorPayload(healthRes, tr('读取会话健康状态失败', 'Failed to load session health'))
          : null;

        var wtRes = results[1];
        state.worktreeReadFailed = wtRes?.ok === false;
        if (wtRes && wtRes.ok === true) {
          state.worktreeStatus = wtRes;
        } else {
          state.worktreeStatus = null;
        }
        render();
        announceGoalChanges(ctx);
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
      var revision = sessionRevision;
      if (!ownsSession(ctx, revision)) return null;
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
        // A prepared draft remains recoverable on its source thread. A late
        // response must never authorize a second call from a different chat.
        if (!ownsSession(ctx, revision)) return null;
        if (!prep || prep.ok !== true || !prep.transaction) {
          setError(prep, tr('整理交接草稿失败', 'Failed to prepare handoff'));
          return prep;
        }
        var committed = await bridge.sessionHandoffCommit({
          spaceId: ctx.spaceId,
          transactionId: prep.transaction.id,
          autoDraft: true
        });
        if (!ownsSession(ctx, revision)) return null;
        if (!committed || committed.ok !== true) {
          await refresh(ctx);
          if (!ownsSession(ctx, revision)) return committed;
          setError(committed, tr('提交交接并开新对话失败', 'Failed to commit handoff'));
          return committed;
        }
        onToast(tr('已整理交接并开启新对话', 'Handoff committed to new conversation'));
        await refresh(ctx);
        if (ownsSession(ctx, revision) && committed.targetThread?.id) {
          onNavigateThread({
            spaceId: ctx.spaceId,
            threadId: committed.targetThread.id,
            sourceThreadId: sourceThreadId,
            direction: 'target'
          });
        }
        return committed;
      } catch (err) {
        if (!ownsSession(ctx, revision)) return null;
        setError(err, tr('一键交接失败', 'Handoff failed'));
        return null;
      } finally {
        if (ownsSession(ctx, revision)) {
          state.handoffBusy = false;
          render();
        }
      }
    }

    async function runRecoverHandoff(txId) {
      if (state.handoffBusy || !bridge || typeof bridge.sessionHandoffRecover !== 'function') return null;
      var ctx = resolveCtx();
      var revision = sessionRevision;
      if (!ownsSession(ctx, revision)) return null;
      state.handoffBusy = true;
      clearError();
      render();
      try {
        var res = await bridge.sessionHandoffRecover({
          spaceId: ctx.spaceId,
          ...(txId ? { transactionId: txId } : {}),
          autoCommit: true
        });
        if (!ownsSession(ctx, revision)) return null;
        if (!res || res.ok !== true) {
          setError(res, tr('恢复交接失败', 'Failed to recover handoff'));
          return res;
        }
        onToast(tr('已核查并恢复交接状态', 'Handoff recovery processed'));
        await refresh(ctx);
        if (ownsSession(ctx, revision) && res.activeDriverThreadId) {
          onNavigateThread({ spaceId: ctx.spaceId, threadId: res.activeDriverThreadId, direction: 'target' });
        }
        return res;
      } catch (err) {
        if (!ownsSession(ctx, revision)) return null;
        setError(err, tr('恢复交接异常', 'Recover handoff error'));
        return null;
      } finally {
        if (ownsSession(ctx, revision)) {
          state.handoffBusy = false;
          render();
        }
      }
    }

    async function runCancelHandoff(txId) {
      if (state.handoffBusy || !bridge || typeof bridge.sessionHandoffCancel !== 'function' || !txId) return null;
      var ctx = resolveCtx();
      var revision = sessionRevision;
      if (!ownsSession(ctx, revision)) return null;
      state.handoffBusy = true;
      clearError();
      render();
      try {
        var res = await bridge.sessionHandoffCancel({ spaceId: ctx.spaceId, transactionId: txId });
        if (!ownsSession(ctx, revision)) return null;
        if (!res || res.ok !== true) {
          setError(res, tr('取消交接失败', 'Failed to cancel handoff'));
          return res;
        }
        onToast(tr('已取消未完成的交接事务', 'Pending handoff canceled'));
        await refresh(ctx);
        return res;
      } catch (err) {
        if (!ownsSession(ctx, revision)) return null;
        setError(err, tr('取消交接异常', 'Cancel handoff error'));
        return null;
      } finally {
        if (ownsSession(ctx, revision)) {
          state.handoffBusy = false;
          render();
        }
      }
    }

    async function requestAdvice(customQuestion) {
      if (state.adviceBusy || !bridge || typeof bridge.sessionAdviceRequest !== 'function') return null;
      var ctx = resolveCtx();
      var revision = sessionRevision;
      if (!ownsSession(ctx, revision)) return null;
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
        if (!ownsSession(ctx, revision)) return null;
        if (!res || res.ok !== true) {
          setError(res, tr('请贾维斯看一眼失败', 'Sidecar advice failed'));
          return res;
        }
        state.adviceResult = res;
        render();
        return res;
      } catch (err) {
        if (!ownsSession(ctx, revision)) return null;
        setError(err, tr('获取只读建议失败', 'Failed to get read-only advice'));
        return null;
      } finally {
        if (ownsSession(ctx, revision)) {
          state.adviceBusy = false;
          render();
        }
      }
    }

    async function acceptWorktree(lease, actionName) {
      if (!bridge || typeof bridge.worktreeL1Accept !== 'function' || !lease) return null;
      var ctx = resolveCtx();
      if (state.contextKey !== computeContextKey(ctx) || state.worktreeReadFailed) return null;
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

    async function controlGoal(delivery, action) {
      var ctx = resolveCtx();
      var goal = delivery.goalSupervision;
      var lease = delivery.lease;
      var runId = delivery.run?.id || lease.runId;
      var stopping = action === 'stop';
      var method = stopping ? bridge?.worktreeL1Stop : bridge?.worktreeL1Continue;
      var allowed = stopping ? goal?.canStop === true : goal?.canContinue === true;
      var key = action + ':' + lease.id;
      if (!allowed || typeof method !== 'function' || pendingGoalActions.has(key) ||
          ctx.spaceId !== 'personal' || !worktreeDeliveries(ctx).includes(delivery) ||
          !lease.projectId || !runId ||
          !Number.isSafeInteger(lease.revision) || !Number.isSafeInteger(lease.controlEpoch)) return null;
      pendingGoalActions.add(key);
      clearError();
      render();
      var errorMessage = stopping
        ? tr('停止请求尚未确认', 'Stop request is unconfirmed')
        : tr('继续执行请求尚未确认', 'Continuation request is unconfirmed');
      try {
        var res = await method({
          spaceId: 'personal',
          scopeRevision: ctx.scopeRevision,
          projectId: lease.projectId,
          leaseId: lease.id,
          runId: runId,
          expectedRevision: lease.revision,
          expectedControlEpoch: lease.controlEpoch,
          operationId: root.crypto?.randomUUID?.() || 'goal-ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2),
          ...(!stopping ? { humanConfirmed: true } : {})
        });
        if (!isCurrentContext(ctx)) return res;
        if (!res || res.ok !== true) {
          setGoalError(res, errorMessage, lease.id);
        } else {
          onToast(stopping ? tr('已收到停止请求，请查看运行状态。', 'Stop requested. Check the run status.')
            : tr('已收到继续执行请求。', 'Continuation requested.'));
        }
        await refresh(ctx);
        return res;
      } catch (err) {
        if (isCurrentContext(ctx)) {
          setGoalError(err, errorMessage, lease.id);
          await refresh(ctx);
        }
        return null;
      } finally {
        pendingGoalActions.delete(key);
        if (!state.destroyed) render();
      }
    }

    function firstInvalidGoalField(ctx, draft) {
      var regression = draft.checkKind === 'regression';
      if (!goalWorkers(ctx).some(function (bot) { return bot.id === draft.workerBotId && (!regression || bot.kind === 'codex'); })) return 'workerBotId';
      if (!goalSupervisors().some(function (bot) { return bot.id === draft.supervisorBotId; })) return 'supervisorBotId';
      if (regression) return null;
      var encoder = typeof root.TextEncoder === 'function' ? new root.TextEncoder() : null;
      if (!draft.file.trim() || encoder && encoder.encode(draft.file.trim()).length > 180) return 'file';
      if (!draft.contains.trim() || encoder && encoder.encode(draft.contains).length > 1000) return 'contains';
      return null;
    }

    async function dispatchWorktreeL1() {
      if (state.dispatchBusy || state.goalDraft?.fileActionBusy || !bridge || typeof bridge.worktreeL1Dispatch !== 'function') return null;
      var ctx = resolveCtx();
      if (state.contextKey !== computeContextKey(ctx) || state.worktreeReadFailed) return null;
      if (ctx.spaceId !== 'personal' || !ctx.projectId) {
        setError({ code: 'PW_PROJECT_ROOT_REQUIRED', message: tr('请先在左侧打开已绑定目录的个人工程。', 'Select a personal project with a bound folder first.') });
        return null;
      }
      var goalText = str(state.dispatchGoal).trim();
      if (!goalText) {
        setError({ code: 'UW_INVALID_INPUT', message: tr('请输入要在隔离工作树中执行的任务目标。', 'Enter a task goal for the isolated L1 worktree.') });
        mountNode?.querySelector('[data-sh-goal-field="task"]')?.focus?.();
        return null;
      }
      var draft = state.goalDraft;
      if (draft) {
        var invalidField = firstInvalidGoalField(ctx, draft);
        if (invalidField) {
          var messages = {
            workerBotId: tr('请选择当前获准执行目标的本机 Codex 或 DSH Bot。', 'Select a local Codex or DSH Bot authorized to run Goals.'),
            supervisorBotId: tr('请选择当前已授权的监督 Bot。', 'Select an authorized supervising Bot.'),
            file: tr('请输入相对工作树的文件路径，最长 180 字节。', 'Enter a worktree-relative file path up to 180 bytes.'),
            contains: tr('请输入文件须包含的文字，最长 1000 字节。', 'Enter the required file text, up to 1,000 bytes.')
          };
          setError({ code: 'UW_INVALID_INPUT', message: messages[invalidField] });
          mountNode?.querySelector('[data-sh-goal-field="' + invalidField + '"]')?.focus?.();
          return null;
        }
      }
      state.dispatchBusy = true;
      clearError();
      render();
      try {
        var res = await bridge.worktreeL1Dispatch({
          spaceId: 'personal',
          scopeRevision: ctx.scopeRevision,
          projectId: ctx.projectId,
          ...(draft ? {
            workerBotId: draft.workerBotId,
            ...(draft.workflowPackage ? { workflowPackage: draft.workflowPackage } : {}),
            goalSupervision: {
              supervisorBotId: draft.supervisorBotId,
              check: draft.checkKind === 'regression'
                ? { kind: 'regression', checkId: 'goal-status-retry' }
                : { file: draft.file.trim(), contains: draft.contains },
              autoRepair: draft.checkKind !== 'regression' && draft.autoRepair === true,
              reviewDiscussion: draft.reviewDiscussion === true
            }
          } : {
            ...(ctx.botId ? { workerBotId: ctx.botId } : {}),
            ...(ctx.threadId ? { threadId: ctx.threadId } : {})
          }),
          goal: goalText,
          prompt: goalText,
          requestedAutonomyLevel: 'L1'
        });
        if (!isCurrentContext(ctx)) return res;
        if (!res || res.ok !== true) {
          if (draft) setGoalError(res, tr('目标监督启动结果待核查', 'Goal start is unconfirmed'));
          else setError(res, tr('L1 隔离执行未完成', 'L1 isolated dispatch failed'));
          return res;
        }
        state.dispatchGoal = '';
        state.dispatchOpen = false;
        state.goalDraft = null;
        onToast(draft ? tr('已受理目标监督，请查看运行状态。', 'Goal supervision started. Check the run status.')
          : tr('L1 隔离执行已完成，等待你人工确认', 'L1 delivery ready for your confirmation'));
        await refresh(ctx);
        return res;
      } catch (err) {
        if (isCurrentContext(ctx)) {
          if (draft) setGoalError(err, tr('目标监督启动结果待核查', 'Goal start is unconfirmed'));
          else setError(err, tr('发起 L1 隔离执行失败', 'L1 dispatch error'));
        }
        return null;
      } finally {
        state.dispatchBusy = false;
        if (!state.destroyed) render();
      }
    }

    function handleSolutionAction(action, leaseId) {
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
        var list = worktreeDeliveries(ctx);
        var target = leaseId ? list.find(function (d) { return d?.lease?.id === leaseId; })
          : list.find(function (d) { return d?.lease?.status === 'quarantined'; }) || list[0];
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
          actBtn.addEventListener('click', function () { handleSolutionAction(sol.action, err.leaseId); });
          row.appendChild(actBtn);
        }
        li.appendChild(row);
        list.appendChild(li);
      });
      box.appendChild(list);
      if (onDelegateError || onCopyError) {
        var errorActions = el(doc, 'div', 'ob-sh-actions');
        if (onDelegateError) {
          var delegate = el(doc, 'button', 'ob-sh-btn primary', tr('交给本地 Agent…', 'Delegate to local agent…'));
          delegate.type = 'button';
          delegate.addEventListener('click', function () { onDelegateError(err); });
          errorActions.appendChild(delegate);
        }
        if (onCopyError) {
          var copy = el(doc, 'button', 'ob-sh-btn', tr('复制错误信息', 'Copy error details'));
          copy.type = 'button';
          copy.addEventListener('click', function () { onCopyError(err); });
          errorActions.appendChild(copy);
        }
        box.appendChild(errorActions);
      }
      return box;
    }

    function renderAdviceSection(ctx) {
      if (!state.adviceOpen) return null;
      var card = el(doc, 'section', 'ob-sh-card');
      card.setAttribute('aria-label', tr('贾维斯只读建议', 'Jarvis read-only advice'));

      var head = el(doc, 'div', 'ob-sh-card-head');
      head.appendChild(el(doc, 'h4', 'ob-sh-card-title', tr('贾维斯的只读建议', 'Read-only advice from Jarvis')));
      head.appendChild(el(doc, 'span', 'ob-sh-pill', tr('不调用工具或修改文件', 'No tools or file changes')));
      card.appendChild(head);

      var form = el(doc, 'div', 'ob-sh-advice-form');
      var input = el(doc, 'textarea', 'ob-sh-input');
      input.rows = 2;
      input.dataset.shAction = 'advice-question';
      input.value = state.adviceQuestion;
      input.placeholder = tr('想让贾维斯看什么？留空可获取下一步建议。', 'Optional question. Leave blank for next steps.');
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
      closeBtn.dataset.shAction = 'close-advice';
      closeBtn.addEventListener('click', function () {
        state.adviceOpen = false;
        render();
        mountNode.querySelector('[data-sh-action="toggle-advice"]')?.focus?.({ preventScroll: true });
      });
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

    function renderGoalFields(ctx, parent, draft) {
      var regression = draft.checkKind === 'regression';
      var hint = el(doc, 'p', 'ob-sh-usage-line', tr(
        regression ? '宿主先复现基线失败，再对候选运行同一个浏览器测试。这一检查仅适用于 Bot Studio 源码和本机 Codex。'
          : '宿主在隔离工作树检查证据文件。默认由你决定是否继续下一轮。',
        regression ? 'The host reproduces the baseline failure and runs the same browser test on the candidate. This check requires the Bot Studio source and local Codex.'
          : 'The host checks the evidence file in the isolated worktree. By default, you decide whether to start the next round.'));
      hint.id = 'ob-sh-goal-hint';
      parent.appendChild(hint);
      var fields = el(doc, 'div', 'ob-sh-meta-grid');
      function field(key, labelText, choices, maxLength) {
        var label = el(doc, 'label', 'ob-sh-meta-item');
        label.appendChild(el(doc, 'span', 'ob-sh-meta-label', labelText));
        var wrapper = el(doc, 'span', 'ob-sh-advice-form');
        var control = el(doc, choices ? 'select' : 'input', 'ob-sh-input');
        control.dataset.shGoalField = key;
        control.setAttribute('aria-describedby', hint.id);
        if (choices) {
          if (key !== 'checkKind') {
            var emptyOption = el(doc, 'option', '', tr('请选择', 'Choose…'));
            emptyOption.value = '';
            control.appendChild(emptyOption);
          }
          choices.forEach(function (bot) {
            var kind = key === 'workerBotId' ? goalWorkerKindLabel(bot.kind) : '';
            var option = el(doc, 'option', '', (bot.name || bot.id) + (kind ? ' · ' + kind : ''));
            option.value = bot.id;
            control.appendChild(option);
          });
        } else {
          control.type = 'text';
          control.maxLength = maxLength;
        }
        control.value = draft[key];
        control.disabled = state.dispatchBusy;
        control.addEventListener(choices ? 'change' : 'input', function () { draft[key] = control.value; });
        wrapper.appendChild(control);
        label.appendChild(wrapper);
        fields.appendChild(label);
        return control;
      }
      var checks = [
        { id: 'literal', name: tr('文件包含文字', 'File contains text') },
        { id: 'regression', name: tr('Goal 状态恢复回归', 'Goal status recovery regression') }
      ];
      var checkControl = field('checkKind', tr('验收方式', 'Acceptance check'), checks);
      checkControl.addEventListener('change', function () {
        if (draft.checkKind === 'literal') draft.workflowPackage = null;
        if (draft.checkKind === 'regression' && !goalWorkers(ctx).some(function (bot) {
          return bot.id === draft.workerBotId && bot.kind === 'codex';
        })) draft.workerBotId = '';
        render();
        mountNode?.querySelector('[data-sh-goal-field="checkKind"]')?.focus?.();
      });
      var workers = goalWorkers(ctx).filter(function (bot) { return !regression || bot.kind === 'codex'; });
      var supervisors = goalSupervisors();
      var workerControl = field('workerBotId', tr('执行 Bot', 'Worker Bot'), workers);
      field('supervisorBotId', tr('监督 Bot', 'Supervising Bot'), supervisors);
      if (!regression) {
        field('file', tr('证据文件（相对工作树）', 'Evidence file (worktree-relative)'), null, 180);
        field('contains', tr('文件须包含的文字', 'Required file text'), null, 1000);
      }
      parent.appendChild(fields);
      if (typeof bridge?.goalWorkflowPackage === 'function') {
        var fileActions = el(doc, 'div', 'ob-sh-actions');
        function addPackageButton(action, label) {
          var button = el(doc, 'button', 'ob-sh-btn', label);
          button.type = 'button';
          button.disabled = state.dispatchBusy || draft.fileActionBusy === true;
          button.dataset.shAction = 'goal-workflow-' + action;
          button.addEventListener('click', async function () {
            if (!isCurrentContext(ctx) || state.goalDraft !== draft || draft.fileActionBusy || state.dispatchBusy || state.worktreeReadFailed) return;
            draft.fileActionBusy = true;
            clearError();
            render();
            var fallback = tr('工作流文件操作失败。请检查文件版本，或换一个可写位置再试。',
              'Could not process the workflow file. Check the version or choose another writable folder.');
            try {
              var result = await bridge.goalWorkflowPackage(action);
              if (!isCurrentContext(ctx) || state.goalDraft !== draft || state.worktreeReadFailed) return;
              if (!result?.ok) { setError(normalizeErrorPayload(result, fallback)); return; }
              if (result.canceled) return;
              if (action === 'import') {
                draft.workflowPackage = result.workflowPackage;
                draft.checkKind = 'regression';
                if (!goalWorkers(ctx).some(function (bot) { return bot.id === draft.workerBotId && bot.kind === 'codex'; })) draft.workerBotId = '';
                state.dispatchGoal = result.goal;
              } else {
                onToast(tr('已导出 Goal 工作流。', 'Goal workflow exported.'));
              }
            } catch (error) {
              if (isCurrentContext(ctx) && state.goalDraft === draft) setError(normalizeErrorPayload(error, fallback));
            } finally {
              draft.fileActionBusy = false;
              if (isCurrentContext(ctx) && state.goalDraft === draft) {
                render();
                mountNode?.querySelector('[data-sh-action="goal-workflow-' + action + '"]')?.focus?.();
              }
            }
          });
          fileActions.appendChild(button);
        }
        addPackageButton('import', tr('导入工作流', 'Import workflow'));
        addPackageButton('export', tr('导出自回归工作流', 'Export regression workflow'));
        parent.appendChild(fileActions);
      }
      if (draft.workflowPackage) {
        parent.appendChild(el(doc, 'p', 'ob-sh-usage-line',
          tr('已导入 Bot Studio 自回归工作流 v1。请选择本机执行与监督 Bot。完成后将测试回执交给 agy 独立验收。',
            'Bot Studio self-regression workflow v1 imported. Choose local worker and supervising Bots. Send the finished test receipt to agy for independent acceptance.')));
      }

      var dshHint = el(doc, 'p', 'ob-sh-usage-line ob-sh-goal-worker-note', tr(
        '所选 DSH Bot 可能将你批准的 UTF-8 证据文件内容发送给执行模型。它的读取与写入工具仅可访问该文件。',
        'The selected DSH Bot may send the contents of the approved UTF-8 evidence file to its worker model. Its read and write tools are limited to that file.'));
      dshHint.id = 'ob-sh-goal-dsh-hint';
      function syncWorkerHint() {
        var selected = workers.find(function (bot) { return bot.id === workerControl.value; });
        dshHint.hidden = selected?.kind !== 'dsh';
        workerControl.setAttribute('aria-describedby', dshHint.hidden ? hint.id : hint.id + ' ' + dshHint.id);
      }
      workerControl.addEventListener('change', syncWorkerHint);
      syncWorkerHint();
      parent.appendChild(dshHint);

      function option(key, name, hintId, detail) {
        var policy = el(doc, 'div', 'ob-sh-goal-policy');
        var label = el(doc, 'label', 'ob-sh-goal-check');
        var toggle = el(doc, 'input');
        var description = el(doc, 'p', 'ob-sh-usage-line', detail);
        description.id = hintId;
        toggle.type = 'checkbox';
        toggle.dataset.shGoalField = key;
        toggle.setAttribute('aria-describedby', description.id);
        toggle.checked = draft[key] === true;
        toggle.disabled = state.dispatchBusy;
        toggle.addEventListener('change', function () { draft[key] = toggle.checked; });
        label.appendChild(toggle);
        label.appendChild(el(doc, 'span', '', name));
        policy.appendChild(label);
        policy.appendChild(description);
        parent.appendChild(policy);
      }
      if (!regression) option('autoRepair', tr('允许自动修复一次', 'Allow one automatic repair'), 'ob-sh-goal-auto-repair-hint', tr(
        '宿主证据检查失败且监督 Bot 明确建议继续时，可在原工作树自动修复。额度 1 次，采纳仍需你确认。',
        'When the host evidence check fails and the supervising Bot explicitly recommends another round, repair can run in the same worktree. One automatic round is allowed. You still confirm acceptance.'));
      option('reviewDiscussion', tr('启用复核讨论', 'Enable review discussion'), 'ob-sh-goal-discussion-hint', tr(
        '每轮进入复核时，会另发一次不使用工具的评议请求。监督 Bot 会参考意见，讨论只提供建议。',
        'When a round reaches review, a separate, tool-free critic request is sent for the supervising Bot to consider. The discussion is advisory.'));

      if (!workers.length || !supervisors.length) {
        parent.appendChild(el(doc, 'p', 'ob-sh-usage-line', tr(
          '请选择获准执行目标的本机 Codex 或 DSH Bot，并在角色市场为本机监督 Bot 授权。',
          'Select an authorized local Codex or DSH worker and grant supervision to a local Bot in the role market.')));
      }
    }

    function renderGoalRounds(ctx, goalRounds, inspected) {
      if (!goalRounds.length) return null;
      var triggers = {
        initial: tr('首次执行', 'Initial run'),
        human: tr('人工确认继续', 'Manually continued'),
        auto: tr('自动修复', 'Automatic repair')
      };
      var list = el(doc, 'ol', 'ob-sh-goal-rounds');
      list.setAttribute('aria-label', tr('各轮执行记录', 'Execution rounds'));
      goalRounds.forEach(function (round) {
        var title = tr('第 ' + round.round + ' 轮', 'Round ' + round.round);
        var item = el(doc, 'li', 'ob-sh-goal-round');
        var trigger = Object.hasOwn(triggers, round.trigger) ? ' · ' + triggers[round.trigger] : '';
        item.appendChild(el(doc, 'h5', 'ob-sh-goal-round-title', title + trigger));
        var changes = round.changes;
        if (changes && [changes.filesChanged, changes.insertions, changes.deletions, changes.untracked].every(
          function (value) { return Number.isSafeInteger(value) && value >= 0; })) {
          var stats = changes.filesChanged + tr(' 个文件', ' file(s)') + ' (+' + changes.insertions + ' / −' + changes.deletions + ')';
          if (changes.untracked > 0) {
            stats += ' · ' + tr('其中 ' + changes.untracked + ' 个未跟踪', changes.untracked + ' untracked');
          }
          item.appendChild(el(doc, 'div', 'ob-sh-meta-value', tr('宿主改动统计', 'Host change counts') + ' · ' + stats));
        }
        if (round.evidence) {
          item.appendChild(el(doc, 'div', 'ob-sh-meta-value',
            tr('宿主证据检查', 'Host evidence check') + ' · ' + goalEvidenceLabel(round.evidence)));
          if (inspected && round.evidence.sha256) {
            item.appendChild(el(doc, 'div', 'ob-sh-mono ob-sh-meta-value', 'SHA-256 · ' + round.evidence.sha256));
          }
        }
        if (typeof round.critique?.note === 'string' && round.critique.note.trim()) {
          item.appendChild(el(doc, 'div', 'ob-sh-meta-value', tr('评议意见', 'Critic note') + ' · ' + round.critique.note));
        }
        if (round.review) {
          item.appendChild(el(doc, 'div', 'ob-sh-meta-value',
            tr('监督复核', 'Supervisor review') + ' · ' + goalReviewLabel(ctx, round.review)));
        }
        list.appendChild(item);
      });
      return list;
    }

    function renderWorktreeSection(ctx) {
      if (state.worktreeReadFailed && state.contextKey === computeContextKey(ctx)) {
        var errorBox = el(doc, 'section', 'ob-sh-error-box');
        var message = el(doc, 'p', 'ob-sh-error-title',
          tr('读取工作树状态失败', 'Failed to load worktree status'));
        message.setAttribute('role', 'alert');
        errorBox.appendChild(message);

        var retry = el(doc, 'button', 'ob-sh-btn', tr('刷新工作树状态', 'Refresh worktree status'));
        retry.type = 'button';
        retry.dataset.shAction = 'refresh-worktree';
        retry.addEventListener('click', function () {
          if (isCurrentContext(ctx) && !inFlightRefresh && state.worktreeReadFailed) void refresh(ctx);
        });
        errorBox.appendChild(retry);
        return errorBox;
      }
      var deliveries = worktreeDeliveries(ctx);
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
        dInput.readOnly = !!state.goalDraft?.workflowPackage;
        dInput.disabled = !!state.goalDraft && state.dispatchBusy;
        dInput.dataset.shGoalField = 'task';
        dInput.setAttribute('aria-label', tr('任务目标', 'Task goal'));
        dInput.placeholder = tr('输入需要在隔离 git worktree 分支中执行的任务目标…', 'Goal to execute inside an isolated git worktree branch…');
        dInput.addEventListener('input', function () { state.dispatchGoal = dInput.value; });
        dForm.appendChild(dInput);

        var draft = state.goalDraft;
        var runBtn = el(doc, 'button', 'ob-sh-btn primary',
          state.dispatchBusy ? tr('执行中…', 'Running…') : draft ? tr('开始目标监督', 'Start goal supervision')
            : tr('在隔离 worktree 执行', 'Run in worktree'));
        runBtn.type = 'button';
        runBtn.disabled = state.dispatchBusy || draft?.fileActionBusy === true;
        runBtn.dataset.shAction = 'worktree-dispatch';
        runBtn.addEventListener('click', function () { void dispatchWorktreeL1(); });
        dCard.appendChild(dForm);
        if (ctx.spaceId === 'personal' && ctx.projectId && (draft ||
            typeof bridge?.worktreeL1Stop === 'function' && Array.isArray(state.worktreeStatus?.goalSupervisors))) {
          var toggleLabel = el(doc, 'label', 'ob-sh-advice-form');
          var goalToggle = el(doc, 'input');
          goalToggle.type = 'checkbox';
          goalToggle.dataset.shGoalField = 'toggle';
          goalToggle.checked = !!draft;
          goalToggle.disabled = state.dispatchBusy || draft?.fileActionBusy === true;
          goalToggle.addEventListener('change', function () {
            state.goalDraft = goalToggle.checked ? {
              workerBotId: '', supervisorBotId: '', checkKind: 'literal', file: '', contains: '', autoRepair: false, reviewDiscussion: false
            } : null;
            render();
          });
          toggleLabel.appendChild(goalToggle);
          toggleLabel.appendChild(el(doc, 'span', '', tr('启用目标监督', 'Enable goal supervision')));
          dCard.appendChild(toggleLabel);
          if (draft) renderGoalFields(ctx, dCard, draft);
        }
        if (draft) {
          var submitRow = el(doc, 'div', 'ob-sh-actions');
          submitRow.appendChild(runBtn);
          dCard.appendChild(submitRow);
        } else {
          dForm.appendChild(runBtn);
        }
        wrap.appendChild(dCard);
      }

      deliveries.forEach(function (delivery) {
        var lease = delivery && delivery.lease;
        if (!lease) return;
        var goal = delivery.goalSupervision;
        var stopPending = pendingGoalActions.has('stop:' + lease.id);
        var continuePending = pendingGoalActions.has('continue:' + lease.id);
        var isBusy = state.worktreeBusyId === lease.id || stopPending || continuePending;
        var isQuarantined = lease.status === 'quarantined';
        var isReleased = lease.status === 'released';
        var goalRounds = Array.isArray(goal?.rounds) ? goal.rounds.filter(function (round) {
          return Number.isSafeInteger(round?.round) && round.round > 0;
        }) : [];
        var currentGoalRound = goalRounds.find(function (round) { return round.round === goal?.round; });
        var isInspected = state.inspectedLeaseId === lease.id;
        var card = el(doc, 'section', 'ob-sh-card');
        if (isQuarantined) card.dataset.tone = 'quarantined';
        card.dataset.leaseId = lease.id;

        var head = el(doc, 'div', 'ob-sh-card-head');
        head.appendChild(el(doc, 'h4', 'ob-sh-card-title',
          (delivery.task && delivery.task.goal) ? str(delivery.task.goal) : tr('个人 L1 隔离 worktree 交付', 'Personal L1 worktree delivery')));
        var statusPill = el(doc, 'span', 'ob-sh-pill', goal ? goalStatusLabel(goal.status) : leaseStatusLabel(lease.status));
        statusPill.dataset.tone = goal?.outcome === 'unknown' ? 'danger' : leaseStatusTone(lease.status);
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

        if (goal) {
          if (goal.workerBotId) {
            var worker = ctx.bots.find(function (bot) { return bot?.id === goal.workerBotId; });
            var kind = goalWorkerKindLabel(goal.workerKind);
            addMeta(tr('执行 Bot', 'Worker Bot'), (worker?.name || goal.workerBotId) + (kind ? ' · ' + kind : ''), false);
          }
          var supervisor = ctx.bots.find(function (bot) { return bot?.id === goal.supervisorBotId; });
          addMeta(tr('监督 Bot', 'Supervising Bot'), supervisor?.name || goal.supervisorBotId, false);
          if (Number.isSafeInteger(goal.round) && Number.isSafeInteger(goal.maxRounds)) {
            addMeta(tr('目标轮次', 'Goal round'), goal.round + ' / ' + goal.maxRounds, false);
          }
          if (typeof goal.autoRepair === 'boolean') {
            var repairStatus = !goal.autoRepair ? tr('未启用', 'Off')
              : goal.autoRepairUsed === true ? tr('已用 1 / 1 次', '1 / 1 used') : tr('已用 0 / 1 次', '0 / 1 used');
            addMeta(tr('自动修复额度', 'Automatic repair allowance'), repairStatus, false);
          }
          if (typeof goal.reviewDiscussion === 'boolean') {
            addMeta(tr('复核讨论', 'Review discussion'), goal.reviewDiscussion ? tr('已启用', 'On') : tr('未启用', 'Off'), false);
          }
          if (goal.evidence && !currentGoalRound?.evidence) {
            addMeta(tr('宿主证据检查', 'Host evidence check'), goalEvidenceLabel(goal.evidence), false);
            if (isInspected && goal.evidence.sha256) {
              addMeta('SHA-256', goal.evidence.sha256, true);
            }
          }
          if (goal.baselineEvidence) {
            addMeta(tr('基线回归', 'Baseline regression'), goalEvidenceLabel(goal.baselineEvidence), false);
            if (isInspected && goal.baselineEvidence.sha256) {
              addMeta(tr('基线 SHA-256', 'Baseline SHA-256'), goal.baselineEvidence.sha256, true);
            }
          }
          if (goal.workflowPackage) {
            addMeta(tr('工作流', 'Workflow'), tr('Bot Studio 自回归 v1 · 独立验收 agy',
              'Bot Studio self-regression v1 · agy independent acceptance'), false);
          }
        }

        var verifier = delivery.verifierReceipt;
        if (goal?.evidence?.kind === 'regression') {
          addMeta(tr('宿主回归测试', 'Host regression test'), goalEvidenceLabel(goal.evidence), false);
          if (isInspected && goal.evidence.report?.driverSha256) {
            addMeta(tr('测试 SHA-256', 'Test SHA-256'), goal.evidence.report.driverSha256, true);
          }
        } else if (verifier) {
          var vPassed = verifier.passed === true || verifier.ok === true || verifier.verifierOk === true;
          var vFailed = !vPassed && (verifier.passed === false || verifier.ok === false || verifier.verifierOk === false);
          var vLabel = goal && (verifier.checksCount === 0 || Array.isArray(verifier.checks) && !verifier.checks.length)
            ? tr('未运行测试', 'No tests run')
            : vPassed ? tr('通过', 'Passed') : (vFailed ? tr('未通过', 'Failed') : tr('待核查', 'Pending'));
          var diff = verifier.diffStats;
          var diffText = diff
            ? tr(' · 改动 ' + (diff.filesChanged || 0) + ' 文件 (+' + (diff.insertions || 0) + '/-' + (diff.deletions || 0) + ')',
                ' · ' + (diff.filesChanged || 0) + ' file(s) (+' + (diff.insertions || 0) + '/-' + (diff.deletions || 0) + ')')
            : '';
          var touchedNote = verifier.touchedExistingTests
            ? tr(' · 触及既有测试文件', ' · Touched existing tests')
            : '';
          addMeta(tr('独立测试回执', 'Verifier receipt'), vLabel + diffText + touchedNote, false);
        } else {
          addMeta(tr('独立测试回执', 'Verifier receipt'), tr('暂无回执', 'No receipt yet'), false);
        }

        var reviewer = delivery.reviewerReceipt;
        if (goal?.review && !currentGoalRound?.review) {
          addMeta(tr('只读复核', 'Read-only review'), goalReviewLabel(ctx, goal.review), false);
        } else if (!goal && reviewer) {
          addMeta(tr('贾维斯证据摘要', 'Jarvis evidence'), str(reviewer.decision || reviewer.status || tr('待审阅', 'Pending')) +
            (reviewer.reason ? ' · ' + reviewer.reason : ''), false);
        } else if (!goal) {
          addMeta(tr('贾维斯证据摘要', 'Jarvis evidence'), tr('等待独立审阅', 'Pending review'), false);
        }
        card.appendChild(grid);
        var roundList = renderGoalRounds(ctx, goalRounds, isInspected);
        if (roundList) card.appendChild(roundList);

        if (isQuarantined) {
          var qMessage = goal && goal.autoRepairUsed === true
            ? tr('结果未知，已隔离保留分支与目录，此轮不会自动重试。原因：',
              'Outcome unknown. The isolated branch and worktree were preserved. This round will not retry automatically. Reason: ')
            : tr('结果未知，已隔离保留分支与目录，未自动重试或删除。原因：',
              'Outcome unknown; branch and worktree preserved without auto-retry or deletion. Reason: ');
          var qNote = el(doc, 'div', 'ob-sh-excerpt', qMessage + str(lease.outcomeUnknownReason, tr('执行中断', 'Execution interrupted')));
          card.appendChild(qNote);
        } else if (isInspected && verifier) {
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
        acceptBtn.disabled = isBusy || isQuarantined || isReleased || lease.status === 'active' || !!goal && goal.canAccept !== true;
        acceptBtn.addEventListener('click', function () { void acceptWorktree(lease, 'continue_local'); });
        actions.appendChild(acceptBtn);

        var inspectBtn = el(doc, 'button', 'ob-sh-btn', tr('查看现场', 'Inspect scene'));
        inspectBtn.type = 'button';
        inspectBtn.dataset.shAction = 'worktree-inspect';
        inspectBtn.dataset.leaseId = lease.id;
        inspectBtn.disabled = isBusy;
        inspectBtn.addEventListener('click', function () { void inspectWorktree(lease); });
        actions.appendChild(inspectBtn);

        if (goal && lease.threadId && lease.threadId !== ctx.threadId) {
          var sessionButton = el(doc, 'button', 'ob-sh-btn link', tr('打开执行会话', 'Open execution session'));
          sessionButton.type = 'button';
          sessionButton.dataset.shAction = 'goal-open-session';
          sessionButton.addEventListener('click', function () {
            onNavigateThread({ spaceId: ctx.spaceId, threadId: lease.threadId, direction: 'target' });
          });
          actions.appendChild(sessionButton);
        }

        if (!goal || lease.status !== 'active') {
          var discardBtn = el(doc, 'button', 'ob-sh-btn danger', tr('废弃', 'Discard'));
          discardBtn.type = 'button';
          discardBtn.dataset.shAction = 'worktree-discard';
          discardBtn.dataset.leaseId = lease.id;
          discardBtn.disabled = isBusy || isReleased;
          discardBtn.addEventListener('click', function () { void discardWorktree(lease); });
          actions.appendChild(discardBtn);
        }

        if (goal?.canContinue === true && typeof bridge?.worktreeL1Continue === 'function') {
          var continueBtn = el(doc, 'button', 'ob-sh-btn primary', tr('继续下一轮', 'Start next round'));
          continueBtn.type = 'button';
          continueBtn.dataset.shAction = 'goal-continue';
          continueBtn.disabled = isBusy;
          continueBtn.addEventListener('click', function () { void controlGoal(delivery, 'continue'); });
          actions.appendChild(continueBtn);
        }
        if (goal?.canStop === true && typeof bridge?.worktreeL1Stop === 'function') {
          var stopBtn = el(doc, 'button', 'ob-sh-btn danger', tr('停止监督', 'Stop supervision'));
          stopBtn.type = 'button';
          stopBtn.dataset.shAction = 'goal-stop';
          stopBtn.disabled = stopPending;
          stopBtn.addEventListener('click', function () { void controlGoal(delivery, 'stop'); });
          actions.appendChild(stopBtn);
        }

        card.appendChild(actions);
        wrap.appendChild(card);
      });
      return wrap;
    }

    function render() {
      if (state.destroyed || !mountNode || !doc) return;
      var activeField = doc.activeElement;
      var focusKey = activeField?.dataset?.shGoalField;
      var sessionFocus = activeField?.dataset?.shAction && mountNode.contains(activeField) && activeField.dataset.shAction;
      var restoreRetryFocus = activeField?.dataset?.shAction === 'refresh-worktree' && mountNode.contains(activeField);
      var from = activeField?.selectionStart;
      var to = activeField?.selectionEnd;
      var ctx = resolveCtx();
      var contextMatches = state.contextKey === computeContextKey(ctx);
      var health = contextMatches ? state.health : null;
      var error = contextMatches ? state.error || state.healthError : null;
      var deliveries = worktreeDeliveries(ctx);
      var worktreeReadFailed = contextMatches && state.worktreeReadFailed;

      var hasPendingHandoff = Boolean(health && health.activeHandoff && health.activeHandoff.status !== 'committed' && health.activeHandoff.status !== 'canceled');
      var hasJump = Boolean(health && (health.handoffTargetThreadId || health.continuedFromThreadId));
      // Hide only the routine personal status when its menu entry is reachable.
      // A missing usage receipt is never interpreted as zero usage.
      var personalDetails = Boolean(health && hasPersonalDetails() && !hasJump && !hasPendingHandoff &&
        !health.frozen && !health.hasOutcomeUnknown && !health.warn && !health.recommendHandoff &&
        (!health.level || health.level === 'ok') && !(health.compactionCount >= WARN_THRESHOLD) &&
        !deliveries.length && !worktreeReadFailed && !state.handoffBusy &&
        !state.dispatchOpen && !error);
      mountNode.dataset.personalChat = String(ctx.spaceId === 'personal' && !!ctx.botId && !ctx.threadId && !ctx.projectId);
      mountNode.dataset.personalDetails = String(personalDetails);
      var showBar = Boolean(
        (health && health.hasThread !== false && (!personalDetails || state.detailsOpen)) ||
        deliveries.length > 0 ||
        worktreeReadFailed ||
        state.adviceOpen ||
        state.adviceBusy ||
        state.dispatchOpen ||
        error
      );
      if (!showBar && !ctx.projectId) {
        mountNode.replaceChildren();
        personalSectionRevision = -1;
        mountNode.hidden = true;
        return;
      }
      mountNode.hidden = false;
      mountNode.className = 'ob-sh-root';

      var bar = el(doc, 'div', 'ob-sh-bar');
      var level = health ? str(health.level, 'ok') : 'ok';
      bar.dataset.level = level;
      if (personalDetails) {
        bar.tabIndex = -1;
        bar.setAttribute('role', 'group');
        bar.setAttribute('aria-label', tr('用量与交接', 'Usage and handoff'));
      }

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
        } else if (!personalDetails) {
          mainCopy.appendChild(el(doc, 'span', 'ob-sh-pill', tr('会话健康', 'Session healthy')));
        }
        var usageInfo = formatUsageSummary(health);
        var noReceipt = personalDetails && usageInfo.unknown && (!health.usageOverview ||
          (health.usageOverview.rounds === 0 && health.usageOverview.tokens?.total == null &&
           !health.usageOverview.uniqueRuns && !health.usageOverview.unknownRuns && !health.usageOverview.conflictingRuns &&
           !Object.keys(health.usage?.accounting?.cost?.byCurrency || {}).length));
        mainCopy.appendChild(el(doc, 'span', 'ob-sh-usage-line',
          noReceipt ? tr('暂无用量数据', 'Usage not yet reported') : usageInfo.label));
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
        adviceBtn.setAttribute('aria-expanded', String(state.adviceOpen));
        adviceBtn.title = tr('只读建议，不调用工具也不修改文件', 'Read-only advice without tools or file writes');
        adviceBtn.addEventListener('click', function () {
          state.adviceOpen = !state.adviceOpen;
          render();
          mountNode.querySelector(state.adviceOpen ? '[data-sh-action="advice-question"]' :
            '[data-sh-action="toggle-advice"]')?.focus?.({ preventScroll: true });
        });
        actions.appendChild(adviceBtn);
        if (personalDetails && !state.adviceOpen) {
          var collapseBtn = el(doc, 'button', 'ob-sh-btn', tr('收起', 'Hide'));
          collapseBtn.type = 'button';
          collapseBtn.dataset.shAction = 'collapse-details';
          collapseBtn.setAttribute('aria-label', tr('收起用量与交接', 'Hide usage and handoff'));
          collapseBtn.addEventListener('click', closePersonalDetails);
          actions.appendChild(collapseBtn);
        }
      }

      if (ctx.spaceId === 'personal' && ctx.projectId && !worktreeReadFailed) {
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
      var adviceNode = renderAdviceSection(ctx);
      // A repeated health event can land between pointerdown and pointerup
      // or during text composition. Keep the same ordinary controls only
      // for an identical view in this conversation. Warnings, recovery,
      // changed sessions and changed capabilities always replace the view.
      if (personalDetails && personalSectionRevision === sessionRevision &&
          mountNode.childElementCount === 1 &&
          mountNode.firstElementChild?.isEqualNode?.(adviceNode || bar) &&
          (!adviceNode || mountNode.querySelector('[data-sh-action="advice-question"]')?.value === state.adviceQuestion)) {
        return;
      }
      personalSectionRevision = personalDetails ? sessionRevision : -1;
      mountNode.replaceChildren();
      // An ordinary personal chat has one inspector at a time. When a warning
      // or recovery arrives, its controls must remain available above advice.
      if (!personalDetails || !state.adviceOpen) mountNode.appendChild(bar);

      if (hasJump && !hasPendingHandoff && health && health.frozen) {
        mountNode.appendChild(el(doc, 'div', 'ob-sh-usage-line',
          tr('原会话已冻结为只读记录，后续执行请在新对话继续。', 'Source conversation is frozen read-only; continue execution in the target thread.')));
      }

      var errNode = renderErrorBox(error);
      if (errNode) mountNode.appendChild(errNode);

      if (adviceNode) mountNode.appendChild(adviceNode);

      var wtNode = renderWorktreeSection(ctx);
      if (wtNode) mountNode.appendChild(wtNode);
      if (restoreRetryFocus) {
        var retry = mountNode.querySelector('[data-sh-action="refresh-worktree"]');
        if (!retry) bar.tabIndex = -1;
        (retry || bar).focus({ preventScroll: true });
      } else if (focusKey) {
        var focused = mountNode.querySelector('[data-sh-goal-field="' + focusKey + '"]');
        focused?.focus?.({ preventScroll: true });
        if (Number.isInteger(from) && Number.isInteger(to)) focused?.setSelectionRange?.(from, to);
      } else if (sessionFocus && ['advice-question', 'toggle-advice', 'request-advice', 'close-advice', 'collapse-details', 'handoff-new'].includes(sessionFocus)) {
        var item = mountNode.querySelector('[data-sh-action="' + sessionFocus + '"]');
        item?.focus?.({ preventScroll: true });
        if (Number.isInteger(from) && Number.isInteger(to)) item?.setSelectionRange?.(from, to);
      }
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
      if (goalStatusRegion) goalStatusRegion.textContent = '';
    }

    var controller = {
      refresh: refresh,
      syncContext: syncContext,
      hasPersonalDetails: hasPersonalDetails,
      openPersonalDetails: openPersonalDetails,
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
