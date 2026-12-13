(function (root) {
  'use strict';

  var doc = root.document;
  var MAX_OBJECTIVE = 1500;
  var MAX_CRITERION = 300;
  var MAX_CRITERIA = 10;

  function tr(zh, en, params) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function'
      ? root.OpenBotI18n.t(zh, en, params) : zh;
  }

  function node(tag, className, text) {
    var element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text);
    return element;
  }

  function append(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
  }

  function controlButton(label, operation, primary, disabled) {
    var item = node('button', 'btn desktop-plugin-contribution-action desktop-team-planner-action' + (primary ? ' primary' : ''), label);
    item.type = 'button';
    item.dataset.teamPlannerOperation = operation;
    item.disabled = !!disabled;
    return item;
  }

  function initialLead(bots) {
    var available = Array.isArray(bots) ? bots : [];
    var activeId = root.state && root.state.activeId;
    if (activeId && available.some(function (bot) { return bot.id === activeId; })) return activeId;
    return available.length ? String(available[0].id || '') : '';
  }

  function stateFor(panel) {
    if (!panel.teamPlanner || typeof panel.teamPlanner !== 'object') {
      var leadId = initialLead(panel.bots);
      panel.teamPlanner = {
        leadId: leadId,
        primaryPlannerId: leadId,
        directoryLeadId: '',
        directoryLoaded: false,
        members: [],
        missions: [],
        nextMemberOffset: null,
        nextMissionOffset: null,
        selectedMissionId: '',
        inspection: null,
        inspectionNextOffset: null,
        plannerBotIds: [],
        workerBotIds: [],
        objective: '',
        criteriaText: '',
        maxRounds: 2,
        operationId: '',
        dispatchAccepted: false,
        busy: '',
        busyMissionId: '',
        error: '',
        message: '',
        validationError: ''
      };
    }
    var state = panel.teamPlanner;
    if (!state.leadId) {
      state.leadId = initialLead(panel.bots);
      state.primaryPlannerId = state.leadId;
    }
    return state;
  }

  function botRecord(botId) {
    var bots = root.state && Array.isArray(root.state.bots) ? root.state.bots : [];
    return bots.find(function (bot) { return bot && bot.id === botId; }) || null;
  }

  function executorId(bot) {
    if (!bot) return '';
    if (bot.agent && bot.agent.id) return String(bot.agent.id).indexOf('agent:') === 0 ? bot.agent.id : 'agent:' + bot.agent.id;
    if (bot.executorBinding && bot.executorBinding.executorId) return String(bot.executorBinding.executorId);
    return String(bot.providerId || '');
  }

  function botIdentity(botId, name, className) {
    var item = node('span', 'desktop-team-planner-identity' + (className ? ' ' + className : ''));
    var bot = botRecord(botId);
    var helper = root.OpenBotAgentBrand;
    if (bot && helper && typeof helper.createBotAgentIdentity === 'function') {
      item.appendChild(helper.createBotAgentIdentity(doc, {
        bot: bot,
        executorId: executorId(bot),
        showBotName: false,
        botSize: 'mini'
      }));
    } else {
      var fallback = node('span', 'desktop-team-planner-avatar');
      fallback.setAttribute('aria-hidden', 'true');
      if (root.OpenBotAvatars && root.OpenBotAvatars.neutralMarkup) fallback.innerHTML = root.OpenBotAvatars.neutralMarkup;
      item.appendChild(fallback);
    }
    item.appendChild(node('span', 'desktop-team-planner-member-name', String(name || botId || 'BOT').slice(0, 120)));
    return item;
  }

  function formatStatus(status) {
    var labels = {
      active: ['进行中', 'In progress'], complete: ['已完成', 'Complete'], paused: ['已停止', 'Stopped'],
      needs_user: ['需要处理', 'Needs attention'], failed: ['失败', 'Failed'],
      prepared: ['待派发', 'Prepared'], dispatching: ['正在派发', 'Dispatching'], submitted: ['已提交', 'Submitted'],
      queued: ['排队中', 'Queued'], running: ['运行中', 'Running'], waiting: ['等待中', 'Waiting'],
      done: ['完成', 'Done'], interrupted: ['已中断', 'Interrupted'], canceled: ['已取消', 'Canceled'],
      unknown: ['待核查', 'Needs verification']
    };
    var value = labels[String(status || '').toLowerCase()];
    return value ? tr(value[0], value[1]) : String(status || tr('未知状态', 'Unknown status')).slice(0, 60);
  }

  function formatStage(stage) {
    var labels = {
      proposing: ['规划建议', 'Planning proposals'], planning: ['任务规划', 'Planning'],
      executing: ['执行中', 'Executing'], reviewing: ['验收复核', 'Reviewing']
    };
    var value = labels[String(stage || '').toLowerCase()];
    return value ? tr(value[0], value[1]) : String(stage || '').slice(0, 60);
  }

  function formatTaskKind(kind) {
    var labels = {
      proposal: ['规划建议', 'Planning proposal'], plan: ['分配任务', 'Task plan'],
      execute: ['执行任务', 'Execution'], review: ['验收回执', 'Acceptance review']
    };
    var value = labels[String(kind || '').toLowerCase()];
    return value ? tr(value[0], value[1]) : String(kind || '').slice(0, 60);
  }

  function formatTime(value) {
    if (!Number.isFinite(value) || value <= 0) return '';
    try { return new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value)); }
    catch (_) { return new Date(value).toLocaleString(); }
  }

  function sanitizeText(value, limit) {
    return String(value || '').slice(0, limit || 500);
  }

  function parseCriteria(state) {
    return String(state.criteriaText || '').split(/\r?\n/).map(function (item) { return item.trim(); }).filter(Boolean);
  }

  function invalidateDraft(state) {
    if (state.dispatchAccepted) return;
    state.operationId = '';
    state.validationError = '';
    state.error = '';
  }

  function makeOperationId() {
    return 'tp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function availableContribution(panel, method) {
    return panel.contributions.some(function (item) { return item && item.id === 'team-planner.' + method; });
  }

  function addOption(select, value, label, selected) {
    var option = node('option', '', label);
    option.value = value;
    option.selected = !!selected;
    select.appendChild(option);
  }

  function memberNote(member, type) {
    var eligible = type === 'planner' ? member.canPlan === true : member.canExecute === true;
    if (eligible) {
      var model = sanitizeText(member.configuredModel, 90);
      var harness = sanitizeText(member.harness, 60);
      return [harness, model].filter(Boolean).join(' · ');
    }
    return sanitizeText(member.reason || tr('当前不可用', 'Not available'), 150);
  }

  function memberChoice(member, type, state, index, stale) {
    var isPrimary = type === 'primary';
    var isPlanner = isPrimary || type === 'planner';
    var role = isPlanner ? 'planner' : 'worker';
    var eligible = isPlanner ? member.canPlan === true : member.canExecute === true;
    var choice = node('label', 'desktop-team-planner-member' + (!eligible ? ' is-unavailable' : ''));
    var input = doc.createElement('input');
    input.type = isPrimary ? 'radio' : 'checkbox';
    input.name = isPrimary ? 'desktop-team-planner-primary-' + index : '';
    input.value = String(member.id || '');
    input.dataset.teamPlannerRole = isPrimary ? 'primary' : role;
    input.dataset.teamPlannerBotId = input.value;
    input.checked = isPrimary ? state.primaryPlannerId === input.value :
      (isPlanner ? state.plannerBotIds : state.workerBotIds).indexOf(input.value) >= 0;
    input.disabled = !eligible || !!state.busy || state.dispatchAccepted || (stale && !isPrimary) || (isPlanner && !isPrimary && state.primaryPlannerId === input.value);
    var identity = botIdentity(input.value, member.name, '');
    choice.appendChild(input);
    choice.appendChild(identity);
    var note = memberNote(member, role);
    if (note) choice.appendChild(node('span', 'desktop-team-planner-member-meta', note));
    return choice;
  }

  function renderMemberGroup(container, title, members, role, state, index, stale) {
    var group = node('section', 'desktop-team-planner-member-group');
    var heading = node('h4', 'desktop-team-planner-subheading', title);
    heading.id = 'desktop-team-planner-group-' + role + '-' + index;
    group.setAttribute('role', 'group');
    group.setAttribute('aria-labelledby', heading.id);
    group.appendChild(heading);
    var list = node('div', 'desktop-team-planner-members');
    var eligible = members.filter(function (member) {
      return role === 'worker' ? member.canExecute === true : member.canPlan === true;
    });
    if (!members.length) {
      list.appendChild(node('p', 'desktop-team-planner-empty', tr('先读取成员目录。', 'Read the member directory first.')));
    } else if (!eligible.length) {
      list.appendChild(node('p', 'desktop-team-planner-empty', role === 'worker'
        ? tr('没有可执行的本机 BOT。', 'No local execution Bots are available.')
        : tr('没有可用于主规划的本机 API BOT。', 'No local API Bots are available for planning.')));
    } else {
      members.forEach(function (member) {
        if (role === 'primary' && member.canPlan !== true) return;
        if (role === 'planner' && member.canPlan !== true) return;
        if (role === 'worker' && member.canExecute !== true) return;
        list.appendChild(memberChoice(member, role, state, index, stale));
      });
    }
    group.appendChild(list);
    container.appendChild(group);
  }

  function missionRow(mission, state, index) {
    var row = node('article', 'desktop-team-planner-mission');
    row.dataset.missionId = String(mission.id || '');
    var content = node('div', 'desktop-team-planner-mission-copy');
    var title = node('p', 'desktop-team-planner-mission-title', sanitizeText(mission.objective, 240) || tr('未命名任务', 'Untitled task'));
    var metadata = [formatStatus(mission.status), tr('第 {round}/{maxRounds} 轮', 'Round {round}/{maxRounds}', {
      round: Number.isInteger(mission.round) ? mission.round : '?',
      maxRounds: Number.isInteger(mission.maxRounds) ? mission.maxRounds : '?'
    }), formatStage(mission.stage), formatTime(mission.updatedAt)].filter(Boolean).join(' · ');
    var meta = node('p', 'desktop-team-planner-mission-meta', metadata);
    content.appendChild(title);
    content.appendChild(meta);
    if (mission.reason) content.appendChild(node('p', 'desktop-team-planner-mission-reason', sanitizeText(mission.reason, 300)));
    var actions = node('div', 'desktop-team-planner-row-actions');
    var inspect = controlButton(tr('查看回执', 'View receipts'), 'inspect', false, !!state.busy);
    inspect.dataset.missionId = String(mission.id || '');
    inspect.setAttribute('aria-label', tr('查看任务回执：{objective}', 'View receipts: {objective}', {
      objective: sanitizeText(mission.objective, 100)
    }));
    actions.appendChild(inspect);
    if (mission.status === 'active') {
      var stop = controlButton(state.busy === 'stop' && state.busyMissionId === mission.id
        ? tr('等待停止确认…', 'Waiting for stop approval…') : tr('停止', 'Stop'), 'stop', false, !!state.busy);
      stop.dataset.missionId = String(mission.id || '');
      stop.classList.add('is-danger');
      stop.setAttribute('aria-label', tr('停止团队任务：{objective}', 'Stop mission: {objective}', {
        objective: sanitizeText(mission.objective, 100)
      }));
      actions.appendChild(stop);
    }
    append(row, content, actions);
    return row;
  }

  function memberSummary(items, role, index) {
    var group = node('div', 'desktop-team-planner-run-members');
    group.appendChild(node('h5', '', role === 'planner' ? tr('规划成员', 'Planners') : tr('执行成员', 'Workers')));
    var list = node('div', 'desktop-team-planner-run-member-list');
    (Array.isArray(items) ? items : []).forEach(function (member) {
      var item = node('div', 'desktop-team-planner-run-member');
      item.appendChild(botIdentity(member.id, member.name, ''));
      var metadata = [sanitizeText(member.harness, 60), sanitizeText(member.configuredModel, 100)].filter(Boolean).join(' · ');
      if (metadata) item.appendChild(node('span', 'desktop-team-planner-member-meta', metadata));
      list.appendChild(item);
    });
    if (!Array.isArray(items) || !items.length) list.appendChild(node('p', 'desktop-team-planner-empty', tr('没有成员记录。', 'No member records.')));
    group.appendChild(list);
    return group;
  }

  function receiptRow(receipt, index) {
    var row = node('article', 'desktop-team-planner-receipt');
    var identity = botIdentity(receipt.botId, receipt.botName, '');
    row.appendChild(identity);
    var info = node('div', 'desktop-team-planner-receipt-copy');
    var line = [formatTaskKind(receipt.kind), formatStatus(receipt.status), tr('第 {round} 轮', 'Round {round}', {
      round: Number.isInteger(receipt.round) ? receipt.round : '?'
    })].join(' · ');
    info.appendChild(node('p', 'desktop-team-planner-receipt-title', line));
    var model = receipt.model || receipt.configuredModel;
    var metadata = [sanitizeText(model, 100), sanitizeText(receipt.harness, 60), sanitizeText(receipt.transport, 32)].filter(Boolean).join(' · ');
    var usage = receipt.usage && Number.isSafeInteger(receipt.usage.totalTokens)
      ? tr('{count} tokens', '{count} tokens', { count: receipt.usage.totalTokens }) : '';
    if (usage) metadata = [metadata, usage].filter(Boolean).join(' · ');
    if (metadata) info.appendChild(node('p', 'desktop-team-planner-receipt-meta', metadata));
    append(row, info);
    return row;
  }

  function renderInspection(parent, state, index) {
    var view = state.inspection;
    if (!view) return;
    var section = node('section', 'desktop-team-planner-inspection');
    var header = node('div', 'desktop-team-planner-section-header');
    var title = node('h3', 'desktop-team-planner-heading', tr('团队任务回执', 'Team task receipts'));
    var refresh = controlButton(state.busy === 'inspect' ? tr('正在读取…', 'Reading…') : tr('刷新回执', 'Refresh receipts'), 'inspect-refresh', false, !!state.busy);
    refresh.dataset.missionId = String(view.id || state.selectedMissionId);
    header.append(title, refresh);
    section.appendChild(header);
    section.appendChild(node('p', 'desktop-team-planner-run-meta', [formatStatus(view.status), formatStage(view.stage), tr('第 {round}/{maxRounds} 轮', 'Round {round}/{maxRounds}', {
      round: Number.isInteger(view.round) ? view.round : '?',
      maxRounds: Number.isInteger(view.maxRounds) ? view.maxRounds : '?'
    }), view.id].filter(Boolean).join(' · ')));
    section.appendChild(node('p', 'desktop-team-planner-objective-summary', sanitizeText(view.objective, 1500)));
    if (view.reason) section.appendChild(node('p', 'desktop-team-planner-mission-reason', sanitizeText(view.reason, 400)));
    if (Array.isArray(view.criteria) && view.criteria.length) {
      var criteria = node('ul', 'desktop-team-planner-criteria-summary');
      view.criteria.forEach(function (criterion) { criteria.appendChild(node('li', '', sanitizeText(criterion, MAX_CRITERION))); });
      section.appendChild(criteria);
    }
    var members = node('div', 'desktop-team-planner-run-members-grid');
    members.appendChild(memberSummary(view.planners, 'planner', index));
    members.appendChild(memberSummary(view.workers, 'worker', index));
    section.appendChild(members);
    var receiptHeading = node('h4', 'desktop-team-planner-subheading', tr('分阶段回执', 'Stage receipts'));
    section.appendChild(receiptHeading);
    var receipts = node('div', 'desktop-team-planner-receipts');
    (Array.isArray(view.tasks) ? view.tasks : []).forEach(function (receipt, receiptIndex) {
      receipts.appendChild(receiptRow(receipt, receiptIndex));
    });
    if (!Array.isArray(view.tasks) || !view.tasks.length) {
      receipts.appendChild(node('p', 'desktop-team-planner-empty', tr('目前没有可显示的阶段回执。点击“刷新回执”读取最新状态。', 'No stage receipts are available yet. Refresh receipts to read the latest status.')));
    }
    section.appendChild(receipts);
    if (state.inspectionNextOffset !== null && state.inspectionNextOffset !== undefined) {
      var more = controlButton(tr('加载更多回执', 'Load more receipts'), 'inspect-more', false, !!state.busy);
      more.dataset.missionId = String(view.id || state.selectedMissionId);
      section.appendChild(more);
    }
    parent.appendChild(section);
  }

  function validationError(state) {
    var objective = String(state.objective || '').trim();
    var criteria = parseCriteria(state);
    if (state.directoryLeadId !== state.leadId || !state.directoryLoaded) return tr('先读取当前主规划 BOT 的成员和已保存任务。', 'Read the selected planner’s members and saved missions first.');
    if (!state.primaryPlannerId || state.primaryPlannerId !== state.leadId) return tr('请选择当前会话范围内的主规划 BOT。', 'Choose a primary planner in the current Bot scope.');
    var planner = state.members.find(function (member) { return member.id === state.primaryPlannerId && member.canPlan === true; });
    if (!planner) return tr('主规划 BOT 必须是可用的本机 API BOT。', 'The primary planner must be an available local API Bot.');
    if (!state.workerBotIds.length) return tr('至少选择一位执行 BOT。', 'Choose at least one worker Bot.');
    if (state.workerBotIds.length > 8 || new Set(state.workerBotIds).size !== state.workerBotIds.length) return tr('执行成员最多 8 位，不能重复。', 'Choose up to 8 distinct worker Bots.');
    if (state.plannerBotIds.length > 7 || new Set(state.plannerBotIds).size !== state.plannerBotIds.length) return tr('主规划之外最多选择 7 位规划成员，不能重复。', 'Choose up to 7 additional planners without duplicates.');
    if (!objective || objective.length > MAX_OBJECTIVE) return tr('请填写不超过 1500 字的任务目标。', 'Enter an objective of up to 1,500 characters.');
    if (!criteria.length || criteria.length > MAX_CRITERIA || criteria.some(function (item) { return item.length > MAX_CRITERION; })) {
      return tr('请填写 1 至 10 条验收条件，每条不超过 300 字。', 'Enter 1 to 10 acceptance criteria, each up to 300 characters.');
    }
    if (!Number.isInteger(state.maxRounds) || state.maxRounds < 1 || state.maxRounds > 5) return tr('轮数须为 1 至 5。', 'Rounds must be from 1 to 5.');
    if (!state.workerBotIds.every(function (id) { return state.members.some(function (member) { return member.id === id && member.canExecute === true; }); })) {
      return tr('所选执行 BOT 已不可用，请刷新成员目录。', 'A selected worker is no longer available. Refresh the member directory.');
    }
    if (!state.plannerBotIds.every(function (id) { return state.members.some(function (member) { return member.id === id && member.canPlan === true; }); })) {
      return tr('所选规划 BOT 已不可用，请刷新成员目录。', 'A selected planner is no longer available. Refresh the member directory.');
    }
    return '';
  }

  function updateMission(state, summary) {
    if (!summary || typeof summary.id !== 'string') return;
    var index = state.missions.findIndex(function (mission) { return mission && mission.id === summary.id; });
    if (index < 0) state.missions.unshift(summary);
    else state.missions[index] = Object.assign({}, state.missions[index], summary);
  }

  function focusFeedback(context) {
    var target = doc.getElementById('desktop-team-planner-feedback-' + context.index);
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }

  function runContribution(ctx, method, input, botId, offsetKind) {
    var state = ctx.state;
    if (state.busy || !botId) return Promise.resolve(false);
    if (!availableContribution(ctx.panel, method)) {
      state.error = tr('签名插件没有声明所需的团队操作，请重新读取插件功能。', 'The signed plugin does not declare this team action. Reload its features.');
      state.message = '';
      ctx.render();
      focusFeedback(ctx);
      return Promise.resolve(false);
    }
    var missionId = input && input.missionId || '';
    state.busy = method;
    state.busyMissionId = missionId;
    ctx.panel.invoking = true;
    state.error = '';
    state.validationError = '';
    state.message = tr('等待 Bot Studio 桌面审批…', 'Waiting for Bot Studio desktop approval…');
    ctx.render();
    focusFeedback(ctx);
    var contributionId = 'team-planner.' + method;
    return Promise.resolve().then(function () {
      return ctx.invoke(contributionId, botId, input);
    }).then(function (response) {
      var result = response && response.result;
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(tr('插件回执格式无效。', 'The plugin returned an invalid receipt.'));
      if (method === 'directory') {
        var memberOffset = Number.isInteger(input.memberOffset) ? input.memberOffset : 0;
        var missionOffset = Number.isInteger(input.missionOffset) ? input.missionOffset : 0;
        if (offsetKind === 'members' && memberOffset > 0) {
          state.members = state.members.concat(Array.isArray(result.members) ? result.members : []);
        } else if (memberOffset === 0) {
          state.members = Array.isArray(result.members) ? result.members : [];
        }
        if (offsetKind === 'missions' && missionOffset > 0) {
          state.missions = state.missions.concat(Array.isArray(result.missions) ? result.missions : []);
        } else if (missionOffset === 0) {
          state.missions = Array.isArray(result.missions) ? result.missions : [];
        }
        state.directoryLoaded = true;
        state.directoryLeadId = botId;
        state.nextMemberOffset = result.nextMemberOffset === undefined ? null : result.nextMemberOffset;
        state.nextMissionOffset = result.nextMissionOffset === undefined ? null : result.nextMissionOffset;
        if (!offsetKind && memberOffset === 0 && missionOffset === 0) {
          state.selectedMissionId = '';
          state.inspection = null;
          state.inspectionNextOffset = null;
        }
        state.missions = state.missions.filter(function (mission, index) {
          return mission && mission.id && state.missions.findIndex(function (other) { return other.id === mission.id; }) === index;
        });
        state.message = tr('成员和已保存任务已更新。', 'Members and saved missions are up to date.');
      } else if (method === 'inspect') {
        state.selectedMissionId = String(result.id || missionId);
        if ((Number.isInteger(input.offset) ? input.offset : 0) > 0 && state.inspection && state.inspection.id === state.selectedMissionId) {
          state.inspection = Object.assign({}, result, { tasks: (state.inspection.tasks || []).concat(result.tasks || []) });
        } else {
          state.inspection = result;
        }
        state.inspectionNextOffset = result.nextOffset === undefined ? null : result.nextOffset;
        updateMission(state, result);
        state.message = tr('已读取所选任务的阶段回执。', 'Stage receipts loaded.');
      } else if (method === 'start') {
        updateMission(state, result);
        state.selectedMissionId = String(result.id || '');
        state.inspection = null;
        state.inspectionNextOffset = null;
        state.dispatchAccepted = true;
        state.message = tr('团队任务已记入持久账本。查看回执会再次请求桌面审批。', 'The team mission is in the durable ledger. Viewing receipts will request desktop approval.');
      } else if (method === 'stop') {
        updateMission(state, result);
        if (state.inspection && state.inspection.id === result.id) state.inspection = Object.assign({}, state.inspection, result);
        state.message = tr('停止请求已处理；请查看回执核对各成员终态。', 'The stop request was processed. Review receipts to verify each member’s final state.');
      }
      return true;
    }).catch(function (error) {
      state.error = ctx.errorText(error, tr('团队操作未完成。', 'The team operation did not complete.'));
      state.message = '';
      return false;
    }).then(function (ok) {
      state.busy = '';
      state.busyMissionId = '';
      ctx.panel.invoking = false;
      ctx.render();
      focusFeedback(ctx);
      return ok;
    });
  }

  function render(context) {
    var panel = context.panel;
    var state = stateFor(panel);
    context.state = state;
    var index = context.index;
    var section = node('section', 'desktop-team-planner');
    section.setAttribute('aria-labelledby', 'desktop-team-planner-title-' + index);
    section.dataset.teamPlanner = 'true';

    function act(method, input, botId, offsetKind) {
      return runContribution(context, method, input, botId || state.leadId, offsetKind);
    }

    section.addEventListener('click', function (event) {
      var target = event.target && event.target.closest ? event.target.closest('[data-team-planner-operation]') : null;
      if (!target || !section.contains(target) || target.disabled) return;
      event.preventDefault();
      var operation = target.dataset.teamPlannerOperation;
      if (operation === 'features-retry') { context.loadFeatures(); return; }
      if (operation === 'directory') {
        return act('directory', { memberOffset: 0, missionOffset: 0 });
      }
      if (operation === 'more-members') return act('directory', {
        memberOffset: state.nextMemberOffset, missionOffset: 0
      }, state.leadId, 'members');
      if (operation === 'more-missions') return act('directory', {
        memberOffset: 0, missionOffset: state.nextMissionOffset
      }, state.leadId, 'missions');
      if (operation === 'inspect' || operation === 'inspect-refresh') {
        var requestedMission = target.dataset.missionId || state.selectedMissionId;
        if (!requestedMission) return;
        state.selectedMissionId = requestedMission;
        state.inspection = null;
        state.inspectionNextOffset = null;
        return act('inspect', { missionId: requestedMission, offset: 0 });
      }
      if (operation === 'inspect-more') return act('inspect', {
        missionId: target.dataset.missionId || state.selectedMissionId,
        offset: state.inspectionNextOffset
      });
      if (operation === 'stop') return act('stop', { missionId: target.dataset.missionId || '' });
      if (operation === 'start') {
        var issue = validationError(state);
        if (issue) {
          state.validationError = issue;
          context.render();
          var validationTarget = doc.getElementById('desktop-team-planner-validation-' + index);
          if (validationTarget) validationTarget.focus({ preventScroll: true });
          return;
        }
        if (!state.operationId) state.operationId = makeOperationId();
        var planners = [state.primaryPlannerId].concat(state.plannerBotIds.filter(function (id) { return id !== state.primaryPlannerId; }));
        return act('start', {
          operationId: state.operationId,
          spec: {
            objective: String(state.objective).trim(),
            criteria: parseCriteria(state),
            plannerBotIds: planners,
            workerBotIds: state.workerBotIds.slice(),
            maxRounds: state.maxRounds
          }
        });
      }
      if (operation === 'new-task') {
        state.dispatchAccepted = false;
        state.operationId = '';
        state.objective = '';
        state.criteriaText = '';
        state.workerBotIds = [];
        state.error = '';
        state.validationError = '';
        state.message = tr('新任务草稿已就绪。', 'A new mission draft is ready.');
        context.render();
        var objectiveTarget = doc.getElementById('desktop-team-planner-objective-' + index);
        if (objectiveTarget) objectiveTarget.focus({ preventScroll: true });
      }
    });

    section.addEventListener('change', function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.teamPlannerRole) return;
      var id = String(target.dataset.teamPlannerBotId || target.value || '');
      var role = target.dataset.teamPlannerRole;
      if (role === 'lead') {
        state.leadId = id;
        state.primaryPlannerId = id;
        state.members = [];
        state.missions = [];
        state.directoryLoaded = false;
        state.directoryLeadId = '';
        state.selectedMissionId = '';
        state.inspection = null;
        state.workerBotIds = [];
        state.plannerBotIds = [];
        state.operationId = '';
      } else if (role === 'primary') {
        state.primaryPlannerId = id;
        state.plannerBotIds = state.plannerBotIds.filter(function (value) { return value !== id; });
        if (id !== state.leadId) {
          state.leadId = id;
          state.missions = [];
          state.nextMissionOffset = null;
          state.directoryLeadId = '';
          state.selectedMissionId = '';
          state.inspection = null;
          state.inspectionNextOffset = null;
          state.message = tr('主规划 BOT 已更改，请刷新成员与该 BOT 的已保存任务。', 'The primary planner changed. Refresh its members and saved missions.');
        }
        invalidateDraft(state);
      } else {
        var list = role === 'planner' ? state.plannerBotIds : state.workerBotIds;
        if (target.checked && list.indexOf(id) < 0) list.push(id);
        if (!target.checked) list = list.filter(function (value) { return value !== id; });
        if (role === 'planner') state.plannerBotIds = list;
        else state.workerBotIds = list;
        invalidateDraft(state);
      }
      context.render();
    });

    section.addEventListener('change', function (event) {
      var target = event.target;
      if (!target || !target.dataset || target.dataset.teamPlannerField !== 'rounds') return;
      state.maxRounds = Number(target.value);
      invalidateDraft(state);
      context.render();
    });

    section.addEventListener('input', function (event) {
      var target = event.target;
      if (!target || !target.dataset) return;
      if (target.dataset.teamPlannerField === 'objective') state.objective = String(target.value || '').slice(0, MAX_OBJECTIVE);
      else if (target.dataset.teamPlannerField === 'criteria') state.criteriaText = String(target.value || '').slice(0, MAX_CRITERION * MAX_CRITERIA + MAX_CRITERIA);
      else return;
      invalidateDraft(state);
    });

    var header = node('div', 'desktop-team-planner-header');
    var title = node('h3', 'desktop-team-planner-heading', tr('团队计划', 'Team Planner'));
    title.id = 'desktop-team-planner-title-' + index;
    header.appendChild(title);
    if (panel.loaded && panel.bots.length) {
      if (!state.directoryLoaded) {
        var leadLabel = node('label', 'desktop-team-planner-lead');
        var leadCaption = node('span', '', tr('主规划 BOT', 'Primary planner Bot'));
        var leadSelect = doc.createElement('select');
        leadSelect.id = 'desktop-team-planner-lead-' + index;
        leadSelect.dataset.teamPlannerRole = 'lead';
        addOption(leadSelect, '', tr('选择本机 BOT…', 'Choose a local Bot…'), !state.leadId);
        panel.bots.forEach(function (bot) {
          addOption(leadSelect, String(bot.id || ''), String(bot.name || bot.id).slice(0, 120), state.leadId === bot.id);
        });
        leadLabel.append(leadCaption, leadSelect);
        header.appendChild(leadLabel);
      } else {
        var currentLead = state.members.find(function (member) { return member.id === state.leadId; });
        header.appendChild(botIdentity(state.leadId, currentLead && currentLead.name || state.leadId, 'desktop-team-planner-current-lead'));
      }
    }
    section.appendChild(header);

    if (panel.loading) {
      section.appendChild(node('p', 'desktop-plugin-contribution-status', tr('正在读取签名插件功能…', 'Loading signed plugin actions…')));
    } else if (panel.loadError) {
      section.appendChild(node('p', 'desktop-plugin-contribution-error', panel.loadError));
      section.appendChild(controlButton(tr('重新读取插件功能', 'Reload plugin actions'), 'features-retry', false, !!state.busy));
    } else if (!panel.loaded) {
      section.appendChild(node('p', 'desktop-plugin-contribution-status', tr('展开此区域后读取签名插件声明的功能。', 'Open this section to load actions declared by the signed plugin.')));
    } else if (!['directory', 'inspect', 'start', 'stop'].every(function (method) { return availableContribution(panel, method); })) {
      section.appendChild(node('p', 'desktop-plugin-contribution-error', tr('签名插件缺少团队工作台所需的成员、任务、派发或停止操作。', 'The signed plugin is missing a directory, inspect, start or stop action required by the workbench.')));
    } else if (!panel.bots.length) {
      section.appendChild(node('p', 'desktop-plugin-contribution-status', tr('没有可选的本机个人 BOT。', 'No local personal Bots are available.')));
    } else {
      var notice = node('p', 'desktop-team-planner-note', tr(
        '读取成员、查看回执、派发和停止都由 Bot Studio 桌面版逐项请求审批。各 BOT 保留原有模型、工具与权限设置。',
        'Bot Studio desktop asks for approval each time you read members, inspect receipts, dispatch or stop. Each Bot keeps its existing model, tools and permissions.'
      ));
      notice.setAttribute('role', 'note');
      section.appendChild(notice);

      var directoryActions = node('div', 'desktop-team-planner-toolbar');
      var directory = controlButton(state.busy === 'directory' ? tr('等待读取审批…', 'Waiting for read approval…') :
        (state.directoryLoaded ? tr('刷新成员与任务', 'Refresh members and missions') : state.error
          ? tr('重试读取成员与任务', 'Retry reading members and missions') : tr('读取成员与任务', 'Read members and missions')),
      'directory', !state.directoryLoaded, !!state.busy || !state.leadId);
      directory.id = 'desktop-team-planner-directory-' + index;
      directoryActions.appendChild(directory);
      if (state.busy === 'directory') {
        var pending = node('span', 'desktop-plugin-contribution-status', tr('等待桌面审批…', 'Waiting for desktop approval…'));
        pending.setAttribute('role', 'status');
        pending.setAttribute('aria-live', 'polite');
        directoryActions.appendChild(pending);
      }
      section.appendChild(directoryActions);
      if (state.directoryLoaded && state.directoryLeadId !== state.leadId) {
        section.appendChild(node('p', 'desktop-team-planner-stale', tr('主规划 BOT 已更改。刷新后才能查看该 BOT 的任务并派发。', 'The primary planner changed. Refresh before viewing its missions or dispatching.')));
      }
      if (state.error) {
        var error = node('p', 'desktop-plugin-contribution-error', state.error);
        error.id = 'desktop-team-planner-feedback-' + index;
        error.setAttribute('role', 'alert');
        error.tabIndex = -1;
        section.appendChild(error);
      }
      if (state.message) {
        var message = node('p', 'desktop-plugin-contribution-status', state.message);
        message.id = 'desktop-team-planner-feedback-' + index;
        message.setAttribute('role', 'status');
        message.setAttribute('aria-live', 'polite');
        message.tabIndex = -1;
        section.appendChild(message);
      }

      if (state.directoryLoaded && state.members.length) {
        var stale = state.directoryLeadId !== state.leadId;
        var groups = node('div', 'desktop-team-planner-member-groups');
        renderMemberGroup(groups, tr('主规划 BOT', 'Primary planner'), state.members, 'primary', state, index, stale);
        renderMemberGroup(groups, tr('其他规划 BOT（可选）', 'Additional planners (optional)'), state.members, 'planner', state, index, stale);
        renderMemberGroup(groups, tr('执行 BOT', 'Worker Bots'), state.members, 'worker', state, index, stale);
        section.appendChild(groups);
        if (state.nextMemberOffset !== null && state.nextMemberOffset !== undefined && !stale) {
          section.appendChild(controlButton(tr('加载更多成员', 'Load more members'), 'more-members', false, !!state.busy));
        }
      }

      if (state.directoryLoaded && state.directoryLeadId === state.leadId) {
        var saved = node('section', 'desktop-team-planner-saved');
        var savedHeader = node('div', 'desktop-team-planner-section-header');
        savedHeader.appendChild(node('h3', 'desktop-team-planner-heading', tr('已保存的团队任务', 'Saved team missions')));
        savedHeader.appendChild(controlButton(state.busy === 'directory' ? tr('正在读取…', 'Reading…') : tr('刷新', 'Refresh'), 'directory', false, !!state.busy || !state.leadId));
        saved.appendChild(savedHeader);
        if (state.missions.length) {
          var missionList = node('div', 'desktop-team-planner-missions');
          state.missions.forEach(function (mission) { missionList.appendChild(missionRow(mission, state, index)); });
          saved.appendChild(missionList);
        } else {
          saved.appendChild(node('p', 'desktop-team-planner-empty', tr('当前主规划 BOT 没有已保存的团队任务。', 'The selected primary planner has no saved team missions.')));
        }
        if (state.nextMissionOffset !== null && state.nextMissionOffset !== undefined) {
          saved.appendChild(controlButton(tr('加载更多任务', 'Load more missions'), 'more-missions', false, !!state.busy));
        }
        section.appendChild(saved);
      }

      if (state.directoryLoaded && state.directoryLeadId === state.leadId) {
        var form = node('form', 'desktop-team-planner-form');
        form.addEventListener('submit', function (event) {
          event.preventDefault();
          var start = form.querySelector('[data-team-planner-operation="start"]');
          if (start && !start.disabled) start.click();
        });
        var formHeading = node('h3', 'desktop-team-planner-heading', tr('新建团队任务', 'New team mission'));
        form.appendChild(formHeading);
        var objective = doc.createElement('textarea');
        objective.id = 'desktop-team-planner-objective-' + index;
        objective.maxLength = MAX_OBJECTIVE;
        objective.rows = 3;
        objective.value = state.objective;
        objective.disabled = state.dispatchAccepted || !!state.busy;
        objective.dataset.teamPlannerField = 'objective';
        objective.setAttribute('aria-describedby', 'desktop-team-planner-objective-note-' + index);
        var objectiveLabel = node('label', 'desktop-team-planner-field');
        objectiveLabel.htmlFor = objective.id;
        var objectiveNote = node('p', 'desktop-team-planner-field-note', tr('说明要完成的工作与交付内容，最多 1500 字。', 'Describe the work and deliverable, up to 1,500 characters.'));
        objectiveNote.id = 'desktop-team-planner-objective-note-' + index;
        objectiveLabel.append(node('span', '', tr('任务目标', 'Objective')), objective, objectiveNote);
        form.appendChild(objectiveLabel);
        var criteria = doc.createElement('textarea');
        criteria.id = 'desktop-team-planner-criteria-' + index;
        criteria.rows = 4;
        criteria.maxLength = MAX_CRITERION * MAX_CRITERIA + MAX_CRITERIA;
        criteria.value = state.criteriaText;
        criteria.disabled = state.dispatchAccepted || !!state.busy;
        criteria.dataset.teamPlannerField = 'criteria';
        criteria.placeholder = tr('每行一条，例如：提供可复查的执行结果。', 'One criterion per line, e.g. provide a verifiable execution result.');
        criteria.setAttribute('aria-describedby', 'desktop-team-planner-criteria-note-' + index);
        var criteriaLabel = node('label', 'desktop-team-planner-field');
        criteriaLabel.htmlFor = criteria.id;
        var criteriaCount = parseCriteria(state).length;
        var criteriaNote = node('p', 'desktop-team-planner-field-note', tr('每行一条，1 至 10 条，每条最多 300 字。当前 {count} 条。', 'One per line, 1 to 10 criteria, up to 300 characters each. {count} entered.', { count: criteriaCount }));
        criteriaNote.id = 'desktop-team-planner-criteria-note-' + index;
        criteriaLabel.append(node('span', '', tr('验收条件', 'Acceptance criteria')), criteria, criteriaNote);
        form.appendChild(criteriaLabel);

        var roundsLabel = node('label', 'desktop-team-planner-rounds');
        roundsLabel.appendChild(node('span', '', tr('轮数上限', 'Round limit')));
        var rounds = doc.createElement('select');
        rounds.id = 'desktop-team-planner-rounds-' + index;
        rounds.dataset.teamPlannerField = 'rounds';
        rounds.disabled = state.dispatchAccepted || !!state.busy;
        for (var round = 1; round <= 5; round++) addOption(rounds, String(round), tr('{count} 轮', '{count} rounds', { count: round }), state.maxRounds === round);
        roundsLabel.appendChild(rounds);
        var actions = node('div', 'desktop-team-planner-form-actions');
        actions.appendChild(roundsLabel);
        var startButton = controlButton(state.busy === 'start' ? tr('等待派发审批…', 'Waiting for dispatch approval…') :
          (state.dispatchAccepted ? tr('已派发', 'Dispatched') : tr('派发团队任务', 'Dispatch team mission')),
        'start', true, !!state.busy || state.dispatchAccepted || stale);
        startButton.id = 'desktop-team-planner-start-' + index;
        actions.appendChild(startButton);
        if (state.dispatchAccepted) actions.appendChild(controlButton(tr('新建任务', 'New mission'), 'new-task', false, !!state.busy));
        form.appendChild(actions);
        if (state.validationError) {
          var validation = node('p', 'desktop-plugin-contribution-error', state.validationError);
          validation.id = 'desktop-team-planner-validation-' + index;
          validation.setAttribute('role', 'alert');
          validation.tabIndex = -1;
          form.appendChild(validation);
        }
        if (state.busy === 'start') {
          var dispatchPending = node('p', 'desktop-plugin-contribution-status', tr('派发请求已发送。请在 Bot Studio 桌面审批中核对目标、成员、模型和轮数。', 'Dispatch requested. Review its objective, members, models and round limit in Bot Studio desktop approval.'));
          dispatchPending.setAttribute('role', 'status');
          dispatchPending.setAttribute('aria-live', 'polite');
          form.appendChild(dispatchPending);
        }
        section.appendChild(form);
      }

      if (state.dispatchAccepted && state.selectedMissionId) {
        var accepted = node('p', 'desktop-team-planner-accepted', tr('本次操作已完成一次提交。核对回执后，使用“新建任务”开始另一项工作。', 'This operation was submitted once. Review its receipts before starting another mission.'));
        section.appendChild(accepted);
      }

      if (state.selectedMissionId && !state.inspection) {
        var selectedMission = state.missions.find(function (mission) { return mission.id === state.selectedMissionId; });
        if (selectedMission) {
          var inspectActions = node('div', 'desktop-team-planner-selected-mission');
          inspectActions.appendChild(node('span', '', tr('当前任务：{objective}', 'Selected mission: {objective}', {
            objective: sanitizeText(selectedMission.objective, 140)
          })));
          var openReceipt = controlButton(tr('查看回执', 'View receipts'), 'inspect', false, !!state.busy);
          openReceipt.dataset.missionId = state.selectedMissionId;
          inspectActions.appendChild(openReceipt);
          section.appendChild(inspectActions);
        }
      }
      renderInspection(section, state, index);
    }

    return section;
  }

  root.OpenBotTeamPlanner = Object.freeze({ render: render });
})(window);
