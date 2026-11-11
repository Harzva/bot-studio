(function (root) {
  'use strict';

  function tr(zh, en) {
    return root.OpenBotI18n && typeof root.OpenBotI18n.t === 'function' ? root.OpenBotI18n.t(zh, en) : zh;
  }

  var DETAIL = {
    binding_ok: tr('Bot 绑定有效', 'Bot binding is valid'),
    binding_invalid: tr('Bot 绑定无效，请重新选择执行器', 'Bot binding is invalid; choose an executor again'),
    binding_unverified: tr('Bot 绑定尚未检查', 'Bot binding has not been checked'),
    config_ok: tr('模型配置正常', 'Model configuration is OK'),
    no_provider: tr('未选择模型服务', 'No provider selected'),
    no_model: tr('未填写模型名称', 'No model configured'),
    no_key: tr('未配置模型凭据', 'No model credential'),
    no_base_url: tr('服务地址缺失', 'Missing service address'),
    wiring_ok: tr('Harness 已接线，未发现静态阻断', 'Harness is wired with no static blocker'),
    wiring_missing: tr('Harness 不可用', 'Harness unavailable'),
    wiring_unverified: tr('Harness 尚未检查', 'Harness has not been checked'),
    harness_locked: tr('Harness 保留了上次运行锁，需核查现场', 'Harness retains a prior run lock; inspect it'),
    harness_unavailable: tr('Harness 当前无法接入', 'Harness cannot be admitted'),
    harness_missing: tr('未检测到执行器程序', 'Executor program is not installed'),
    harness_detection_unavailable: tr('执行器检测不可用', 'Executor detection is unavailable'),
    native_unprobed: tr('CLI 执行器尚未接入自检', 'CLI executor is not probed here'),
    native_login_unverified: tr('已检测到执行器程序；登录与握手未验证',
      'Executor is installed; login and protocol handshake are unverified'),
    remote_unprobed: tr('节点端 Harness 尚未接入自检', 'Remote harness is not probed here'),
    executor_outcome_unknown: tr('上次执行结果未知，Harness 暂不能接新任务；可在该 Bot 设置 → 切换执行器 →「记录核对结果」完成核对后恢复',
      'Last run outcome is unknown; the harness cannot admit a new run. Use Bot settings → Switch executor → "Record verified outcome" to resolve it'),
    external_unsupported: tr('外部 AG-UI 执行器，尚未接入自检', 'External AG-UI executor; not probed here'),
    reply_ok: tr('已回复“你好”', 'Replied to hello'),
    reply_empty: tr('没有返回文字', 'Empty reply'),
    tool_ok: tr('能发起工具调用', 'Tool call works'),
    tool_missing: tr('没有发起工具调用', 'No tool call returned'),
    tool_other: tr('调用了错误的工具', 'Called an unexpected tool'),
    api_error: tr('模型服务拒绝请求', 'Provider rejected the request'),
    login_required: tr('需要重新登录', 'Login required'),
    network: tr('无法连接模型服务', 'Cannot reach the provider'),
    timeout: tr('模型响应超时', 'Model timed out'),
    invalid_response: tr('模型返回格式无效', 'Invalid model response'),
    truncated: tr('回答被截断', 'Response truncated'),
    response_too_large: tr('响应过大', 'Response too large'),
    invalid_url: tr('服务地址无效', 'Invalid service address'),
    aborted: tr('检测已取消', 'Check canceled'),
    agent_missing: tr('找不到绑定的智能体', 'Bound agent missing'),
    provider_invalid: tr('模型服务配置无效', 'Invalid provider configuration'),
    not_checked: tr('未检测', 'Not checked'),
    check_failed: tr('检测失败', 'Check failed'),
    unknown: tr('未知原因', 'Unknown reason'),
  };

  var STATUS = {
    healthy: tr('健康', 'Healthy'),
    degraded: tr('待改善', 'Degraded'),
    unhealthy: tr('不健康', 'Unhealthy'),
    unchecked: tr('待检测', 'Not checked'),
    stale: tr('已过期', 'Stale'),
    checking: tr('检测中', 'Checking'),
    unverified: tr('未验证', 'Unverified'),
    not_applicable: tr('不适用', 'N/A'),
  };

  var LAYERS = ['bot', 'harness', 'model'];
  var LAYER_LABEL = {
    bot: tr('Bot', 'Bot'),
    harness: tr('Harness', 'Harness'),
    model: tr('模型', 'Model'),
  };
  var CHECK_LABEL = {
    binding: tr('Bot 绑定', 'Bot binding'),
    config: tr('模型配置', 'Model config'),
    hello: tr('你好回复', 'Hello'),
    tools: tr('工具调用', 'Tools'),
    wiring: tr('Harness', 'Harness'),
  };
  var CHECK_ORDER = { bot: ['binding'], harness: ['wiring'], model: ['config', 'hello', 'tools'] };
  var FILTERS = [
    { id: 'all', label: tr('全部', 'All') },
    { id: 'issues', label: tr('异常', 'Issues') },
    { id: 'model', label: tr('模型异常', 'Model issues') },
    { id: 'harness', label: tr('Harness 异常', 'Harness issues') },
    { id: 'unverified', label: tr('未验证', 'Unverified') },
    { id: 'cooling', label: tr('冷却中', 'Cooling') },
  ];
  var SORTS = [
    { id: 'status', label: tr('异常优先', 'Issues first') },
    { id: 'tokens', label: tr('Token 最多', 'Most tokens') },
    { id: 'replies', label: tr('发言最多', 'Most replies') },
    { id: 'partners', label: tr('互动最多', 'Most social') },
    { id: 'recent', label: tr('最近活跃', 'Recently active') },
  ];
  var VIEWS = [
    { id: 'cards', label: tr('卡片', 'Cards') },
    { id: 'list', label: tr('列表', 'List') },
  ];
  var VIEW_KEY = 'ob-health-view';

  function initialView() {
    try { return window.localStorage && window.localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'cards'; }
    catch (_) { return 'cards'; }
  }

  function persistView() {
    try { if (window.localStorage) window.localStorage.setItem(VIEW_KEY, state.view); } catch (_) {}
  }

  var state = {
    rows: [], at: 0, warning: '', loading: false, error: '',
    running: 0, filter: 'all', sort: 'status', search: '', focusBotId: '', expanded: Object.create(null),
    view: initialView(),
  };
  var dom = {};
  var office = { availability: null, readAt: 0 };
  var focusBefore = null;
  var keyHandler = null;
  var onCloseCallback = null;

  function detailText(code, meta) {
    var status = meta && Number(meta.httpStatus);
    if (code === 'api_error' && status) {
      if (status === 401 || status === 403) return tr('凭据被拒绝，请更新 API Key（HTTP ' + status + '）',
        'Credential rejected; update the API key (HTTP ' + status + ')');
      if (status === 404) return tr('模型或接口不存在（HTTP 404）', 'Model or endpoint not found (HTTP 404)');
      if (status === 408) return tr('模型服务响应超时（HTTP 408）', 'Provider timed out (HTTP 408)');
      if (status === 429) return tr('请求受限或额度不足（HTTP 429）', 'Rate limited or out of quota (HTTP 429)');
      if (status >= 500) return tr('模型服务暂时不可用（HTTP ' + status + '）',
        'Provider temporarily unavailable (HTTP ' + status + ')');
    }
    var text = DETAIL[code] || DETAIL.unknown;
    if (code === 'api_error' && status) text += '（HTTP ' + status + '）';
    return text;
  }

  function el(tag, className, value) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== undefined && value !== null) node.textContent = String(value);
    return node;
  }

  function button(label, className) {
    var node = el('button', className || 'ob-health-btn', label);
    node.type = 'button';
    return node;
  }

  function timeAgo(ms) {
    if (!ms) return tr('从未检测', 'Never checked');
    var diff = Date.now() - ms;
    if (diff < 60000) return tr('刚刚', 'just now');
    if (diff < 3600000) return Math.round(diff / 60000) + tr(' 分钟前', ' min ago');
    if (diff < 86400000) return Math.round(diff / 3600000) + tr(' 小时前', ' h ago');
    return Math.round(diff / 86400000) + tr(' 天前', ' d ago');
  }

  function elapsed(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    return ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + 's';
  }

  function isCooling(row) {
    return Boolean(row && row.restUntil && row.restUntil > Date.now());
  }

  function layer(row, id) {
    return row && row.layers && row.layers[id] ? row.layers[id] : { status: 'unchecked', score: null, detailCode: 'not_checked' };
  }

  function baseStatus(row) {
    return row && row.overall ? row.overall : row.status;
  }

  function displayStatus(row) {
    if (row.status === 'stale') {
      var base = STATUS[baseStatus(row)] || STATUS.unchecked;
      return tr('上次' + base + ' · 已过期', 'Last ' + base + ' · stale');
    }
    return STATUS[row.status] || STATUS[baseStatus(row)] || row.status;
  }

  function statusRank(row) {
    var status = baseStatus(row);
    if (status === 'unhealthy') return 0;
    if (status === 'degraded') return 1;
    if (status === 'unverified') return 2;
    if (row.status === 'stale') return 3;
    if (status === 'unchecked') return 4;
    if (row.status === 'checking') return 5;
    if (status === 'healthy') return 6;
    return 7;
  }

  function sortedRows(rows) {
    return rows.slice().sort(function (a, b) {
      var ua = usageOf(a);
      var ub = usageOf(b);
      if (state.sort === 'tokens') {
        if (ub.totalTokens !== ua.totalTokens) return ub.totalTokens - ua.totalTokens;
        if (ub.meteredRuns !== ua.meteredRuns) return ub.meteredRuns - ua.meteredRuns;
        if (ub.botReplies !== ua.botReplies) return ub.botReplies - ua.botReplies;
      } else if (state.sort === 'replies') {
        if (ub.botReplies !== ua.botReplies) return ub.botReplies - ua.botReplies;
        if (ub.totalMessages !== ua.totalMessages) return ub.totalMessages - ua.totalMessages;
        if (ub.totalTokens !== ua.totalTokens) return ub.totalTokens - ua.totalTokens;
      } else if (state.sort === 'partners') {
        if (ub.botInteractions !== ua.botInteractions) return ub.botInteractions - ua.botInteractions;
        if (ub.partnerCount !== ua.partnerCount) return ub.partnerCount - ua.partnerCount;
        if (ub.botReplies !== ua.botReplies) return ub.botReplies - ua.botReplies;
      } else if (state.sort === 'recent') {
        if (ub.lastActiveAt !== ua.lastActiveAt) return (ub.lastActiveAt || 0) - (ua.lastActiveAt || 0);
        if (ub.botReplies !== ua.botReplies) return ub.botReplies - ua.botReplies;
      }
      var rank = statusRank(a) - statusRank(b);
      if (rank) return rank;
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    });
  }

  function usageOf(row) {
    var u = row && row.usage && typeof row.usage === 'object' ? row.usage : {};
    var num = function (v) { return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0; };
    return {
      botReplies: num(u.botReplies),
      userMessages: num(u.userMessages),
      totalMessages: num(u.totalMessages),
      invocations: num(u.invocations),
      meteredRuns: num(u.meteredRuns),
      inputTokens: num(u.inputTokens),
      outputTokens: num(u.outputTokens),
      totalTokens: num(u.totalTokens),
      cachedTokens: num(u.cachedTokens),
      partnerCount: num(u.partnerCount),
      botInteractions: num(u.botInteractions),
      topPartner: u.topPartner && typeof u.topPartner === 'object' ? {
        botId: String(u.topPartner.botId || ''),
        name: String(u.topPartner.name || u.topPartner.botId || ''),
        avatar: String(u.topPartner.avatar || ''),
        color: String(u.topPartner.color || ''),
        interactions: num(u.topPartner.interactions),
        delegations: num(u.topPartner.delegations),
        chatRooms: num(u.topPartner.chatRooms),
        chatTurns: num(u.topPartner.chatTurns),
      } : null,
      spaces: Array.isArray(u.spaces) ? u.spaces.slice(0, 3).map(function (space) {
        return space && typeof space === 'object' ? {
          spaceId: String(space.spaceId || ''),
          name: String(space.name || space.spaceId || ''),
          replies: num(space.replies),
          invocations: num(space.invocations),
          lastActiveAt: num(space.lastActiveAt) || null,
          role: ['leader', 'member', 'guest'].includes(space.role) ? space.role : 'guest',
        } : null;
      }).filter(Boolean) : [],
      spaceCount: num(u.spaceCount),
      lastActiveAt: num(u.lastActiveAt) || null,
    };
  }

  function formatExact(value) {
    var n = Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
    return n.toLocaleString('en-US');
  }

  function formatCompact(value) {
    var n = Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
    if (n >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 1 : 2).replace(/\.?0+$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '') + 'k';
    return String(n);
  }

  // The pixel office (Habblaud plaza) renders presence from host state and
  // route lights from the availability read model. The list reuses exactly
  // those projections so the two views can never disagree.
  var PRESENCE_FALLBACK = {
    idle: tr('待命', 'Ready'), queued: tr('排队中', 'Queued'), thinking: tr('思考中', 'Thinking'),
    working: tr('执行中', 'Running'), waiting: tr('等你批准', 'Awaiting your approval'),
    done: tr('已完成', 'Completed'), error: tr('执行失败', 'Run failed'), interrupted: tr('已中断', 'Interrupted'),
  };
  var LIGHT_LABEL = {
    on: tr('路线可用', 'Route ready'), dim: tr('路线受限', 'Route degraded'),
    off: tr('路线不可用', 'Route unavailable'), unknown: tr('路线未知', 'Route unknown'),
  };

  function officeBridge() {
    var bridge = root.OpenBotHealthOfficeBridge;
    if (typeof bridge !== 'function') return null;
    try { return bridge() || null; } catch (_) { return null; }
  }

  function officePresence(row) {
    var ctx = officeBridge();
    var fn = ctx && typeof ctx.presenceFor === 'function' ? ctx.presenceFor : null;
    if (!fn) return null;
    try {
      var presence = fn(row.id);
      return presence && typeof presence.status === 'string' ? presence : null;
    } catch (_) { return null; }
  }

  function officeRoute(row) {
    var bots = office.availability && Array.isArray(office.availability.bots) ? office.availability.bots : [];
    return bots.find(function (item) { return item && item.botId === row.id; }) || null;
  }

  function presenceLabel(status) {
    var labels = root.OpenBotPresence && root.OpenBotPresence.labels;
    return (labels && labels[status]) || PRESENCE_FALLBACK[status] || status;
  }

  function loadOfficeAvailability() {
    if (!root.grokbot || typeof root.grokbot.officeAvailability !== 'function') return Promise.resolve();
    return Promise.resolve().then(function () { return root.grokbot.officeAvailability(); }).then(function (next) {
      office.availability = next && Array.isArray(next.bots) ? next : null;
      office.readAt = Date.now();
      if (dom.overlay && !dom.overlay.hidden && state.view === 'list') render();
    }).catch(function () { office.availability = null; });
  }

  function checkOf(row, id) {
    return (row.checks || []).find(function (item) { return item.id === id; });
  }

  function summarize() {
    var out = {
      total: state.rows.length, healthy: 0, degraded: 0, unhealthy: 0,
      unchecked: 0, unverified: 0, stale: 0, cooling: 0,
      usage: {
        botReplies: 0, userMessages: 0, invocations: 0, meteredRuns: 0,
        inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0,
      },
      layers: {
        bot: { healthy: 0, degraded: 0, unhealthy: 0, unverified: 0 },
        harness: { healthy: 0, degraded: 0, unhealthy: 0, unverified: 0 },
        model: { healthy: 0, degraded: 0, unhealthy: 0, unverified: 0 },
      },
    };
    state.rows.forEach(function (row) {
      var status = baseStatus(row);
      if (out[status] !== undefined) out[status] += 1;
      if (row.status === 'stale') out.stale += 1;
      if (isCooling(row)) out.cooling += 1;
      var u = usageOf(row);
      out.usage.botReplies += u.botReplies;
      out.usage.userMessages += u.userMessages;
      out.usage.invocations += u.invocations;
      out.usage.meteredRuns += u.meteredRuns;
      out.usage.inputTokens += u.inputTokens;
      out.usage.outputTokens += u.outputTokens;
      out.usage.totalTokens += u.totalTokens;
      out.usage.cachedTokens += u.cachedTokens;
      LAYERS.forEach(function (id) {
        var statusOfLayer = layer(row, id).status;
        if (out.layers[id][statusOfLayer] !== undefined) out.layers[id][statusOfLayer] += 1;
      });
    });
    return out;
  }

  function addSummaryChip(classSuffix, text, title) {
    var chip = el('span', 'ob-health-chip ob-health-chip-' + classSuffix, text);
    if (title) chip.title = title;
    dom.summary.appendChild(chip);
    return chip;
  }

  function layerSummary(id, counts) {
    var label = LAYER_LABEL[id];
    var parts = [];
    if (counts.healthy) parts.push(tr(counts.healthy + ' 正常', counts.healthy + ' OK'));
    if (counts.degraded) parts.push(tr(counts.degraded + ' 待改善', counts.degraded + ' degraded'));
    if (counts.unhealthy) parts.push(tr(counts.unhealthy + ' 异常', counts.unhealthy + ' failed'));
    if (counts.unverified) parts.push(tr(counts.unverified + ' 未验证', counts.unverified + ' unverified'));
    return label + ' ' + (parts.join(' · ') || tr('待检测', 'not checked'));
  }

  function renderSummary() {
    if (!dom.summary) return;
    dom.summary.textContent = '';
    var s = summarize();
    addSummaryChip('total', tr('共 ' + s.total + ' 个 Bot', s.total + ' Bots'));
    addSummaryChip('stat', tr('累计发言 ' + formatCompact(s.usage.botReplies) + ' 次', 'Replies ' + formatCompact(s.usage.botReplies)),
      tr('全队 Bot 累计发言 ' + formatExact(s.usage.botReplies) + ' 次 · 收到消息 ' + formatExact(s.usage.userMessages) +
        ' 条 · 记录调用 ' + formatExact(s.usage.invocations) + ' 次',
        'Total Bot replies: ' + formatExact(s.usage.botReplies) + ' · User messages: ' + formatExact(s.usage.userMessages) +
        ' · Invocations: ' + formatExact(s.usage.invocations)));
    var fleetTokenText = s.usage.meteredRuns > 0
      ? tr('累计 Token ' + formatCompact(s.usage.totalTokens), 'Tokens ' + formatCompact(s.usage.totalTokens))
      : ((s.usage.botReplies > 0 || s.usage.invocations > 0) ? tr('Token 未上报', 'Tokens unreported') : tr('累计 Token 0', 'Tokens 0'));
    var fleetTokenTitle = s.usage.meteredRuns > 0
      ? tr('已计量合计 ' + formatExact(s.usage.totalTokens) + ' Token（输入 ' + formatExact(s.usage.inputTokens) +
          ' · 输出 ' + formatExact(s.usage.outputTokens) +
          (s.usage.cachedTokens ? ' · 缓存命中 ' + formatExact(s.usage.cachedTokens) : '') +
          ' · 已计量 ' + formatExact(s.usage.meteredRuns) + ' 次调用）',
          'Metered total: ' + formatExact(s.usage.totalTokens) + ' tokens (in ' + formatExact(s.usage.inputTokens) +
          ' · out ' + formatExact(s.usage.outputTokens) + ' · ' + formatExact(s.usage.meteredRuns) + ' metered runs)')
      : tr('当前尚无模型接口上报的 Token 计量记录（CLI 订阅模式或早期对话可能不返回 Token 数量）',
          'No provider-reported token records yet');
    addSummaryChip('stat', fleetTokenText, fleetTokenTitle);
    if (state.focusBotId) {
      var focused = state.rows.find(function (row) { return row.id === state.focusBotId; });
      if (focused) {
        var clear = button(tr('仅看 ' + focused.name + ' ×', 'Only ' + focused.name + ' ×'), 'ob-health-chip ob-health-chip-focus');
        clear.setAttribute('aria-label', tr('清除 Bot 筛选：' + focused.name, 'Clear Bot filter: ' + focused.name));
        clear.addEventListener('click', function () {
          state.focusBotId = '';
          render();
        });
        dom.summary.appendChild(clear);
      }
    }
    if (s.unhealthy) addSummaryChip('bad', tr('总异常 ' + s.unhealthy, s.unhealthy + ' unhealthy'));
    if (s.degraded) addSummaryChip('warn', tr('待改善 ' + s.degraded, s.degraded + ' degraded'));
    if (s.unverified) addSummaryChip('muted', tr('未验证 ' + s.unverified, s.unverified + ' unverified'));
    if (s.cooling) addSummaryChip('warn', tr('冷却 ' + s.cooling, 'Cooling ' + s.cooling));
    LAYERS.forEach(function (id) {
      var count = s.layers[id];
      var suffix = count.unhealthy ? 'bad' : count.degraded || count.unverified ? 'warn' : count.healthy ? 'ok' : 'muted';
      addSummaryChip(suffix, layerSummary(id, count));
    });
  }

  function hasIdentity(row) {
    return Boolean(row && row.identityKey && !row.external);
  }

  function canCheck(row) {
    return Boolean(row && (hasIdentity(row) || row.external));
  }

  function layerTitle(row, id) {
    var value = layer(row, id);
    var ids = CHECK_ORDER[id] || [];
    var first = ids.map(function (checkId) { return checkOf(row, checkId); }).find(function (item) {
      return item && (item.status === 'fail' || item.status === 'unverified');
    });
    return (value.status === 'healthy' ? '' : (STATUS[value.status] || '') + ' · ') +
      (first ? detailText(first.detailCode, first) : '');
  }

  function renderLayerSegment(row, id) {
    var value = layer(row, id);
    var status = value.status || 'unchecked';
    var node = el('div', 'ob-health-layer ob-health-layer-' + status);
    node.dataset.layer = id;
    node.dataset.status = status;
    node.title = layerTitle(row, id);
    var top = el('div', 'ob-health-layer-top');
    top.appendChild(el('span', 'ob-health-layer-label', LAYER_LABEL[id]));
    top.appendChild(el('span', 'ob-health-layer-state', STATUS[status] || status));
    node.appendChild(top);
    var score = Number.isFinite(value.score) ? String(value.score) : '—';
    node.appendChild(el('strong', 'ob-health-layer-score', score));
    return node;
  }

  function issueText(row) {
    if (row.status === 'stale') return tr('结果已过期；下列分数是上次检查，不代表当前状态。',
      'Results are stale; the values below are from the last check, not the current state.');
    var id = row.bottleneck;
    if (!id) return '';
    var value = layer(row, id);
    if (value.status === 'healthy') return '';
    var check = (CHECK_ORDER[id] || []).map(function (checkId) { return checkOf(row, checkId); }).find(function (item) {
      return item && (item.status === 'fail' || item.status === 'unverified');
    });
    if (!check) return LAYER_LABEL[id] + '：' + (STATUS[value.status] || value.status);
    var reason = LAYER_LABEL[id] + '：' + detailText(check.detailCode, check);
    if (check.reason) reason += ' · ' + check.reason;
    return reason;
  }

  function renderCheck(check) {
    var item = el('div', 'ob-health-check-row ob-health-check-' + check.status);
    var head = el('div', 'ob-health-check-head');
    head.appendChild(el('span', 'ob-health-check-name', CHECK_LABEL[check.id] || check.id));
    var status = check.status === 'pass' ? tr('通过', 'Pass') : check.status === 'fail' ? tr('失败', 'Fail') :
      check.status === 'skip' ? tr('未执行', 'Skipped') : tr('未验证', 'Unverified');
    head.appendChild(el('span', 'ob-health-check-result', status));
    item.appendChild(head);
    var reason = detailText(check.detailCode, check);
    if (check.ms) reason += ' · ' + elapsed(check.ms);
    if (check.reason) reason += ' · ' + check.reason;
    item.appendChild(el('p', 'ob-health-check-reason', reason));
    if (check.sample) item.appendChild(el('p', 'ob-health-sample', tr('回复示例：', 'Reply: ') + '“' + check.sample + '”'));
    return item;
  }

  function renderMiniAvatar(peer, identities) {
    var wrap = el('span', 'ob-health-partner-avatar');
    wrap.setAttribute('aria-hidden', 'true');
    var avatars = root.OpenBotAvatars;
    var peerId = peer && (peer.id || peer.botId);
    if (avatars && typeof avatars.markup === 'function') {
      wrap.innerHTML = avatars.markup(peer && peer.avatar, safeColor(peer && peer.color), {
        size: 'list',
        pose: 'idle',
        identity: identities && peerId ? identities.get(peerId) : undefined,
      });
      return wrap;
    }
    var fb = el('span', 'ob-health-partner-avatar-fallback',
      Array.from(String((peer && (peer.name || peerId)) || '?').trim())[0] || 'B');
    fb.style.background = safeColor(peer && peer.color);
    wrap.appendChild(fb);
    return wrap;
  }

  function spotlightBot(targetBotId) {
    if (!targetBotId || !dom.body) return;
    var targetRow = state.rows.find(function (item) { return item.id === targetBotId; });
    if (!targetRow) return;
    if (!matchesFilter(targetRow) || !matchesSearch(targetRow)) {
      state.focusBotId = '';
      state.filter = 'all';
      state.search = '';
      if (dom.search) dom.search.value = '';
      render();
    }
    var cards = dom.body.querySelectorAll('.ob-health-card, .ob-health-listrow');
    var found = null;
    for (var i = 0; i < cards.length; i += 1) {
      if (cards[i].dataset.botId === targetBotId) {
        found = cards[i];
        break;
      }
    }
    if (!found) return;
    if (typeof found.scrollIntoView === 'function') {
      found.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    found.classList.remove('is-spotlight');
    void found.offsetWidth;
    found.classList.add('is-spotlight');
    setTimeout(function () { found.classList.remove('is-spotlight'); }, 1400);
    var expandBtn = found.querySelector('.ob-health-expand');
    if (expandBtn && typeof expandBtn.focus === 'function') expandBtn.focus({ preventScroll: true });
  }

  function renderUsageStrip(row, identities) {
    var u = usageOf(row);
    var strip = el('div', 'ob-health-usage');
    var repliesItem = el('div', 'ob-health-usage-item');
    repliesItem.dataset.metric = 'replies';
    repliesItem.appendChild(el('span', 'ob-health-usage-label', tr('发言', 'Replies')));
    repliesItem.appendChild(el('strong', 'ob-health-usage-val', tr(formatCompact(u.botReplies) + ' 次', formatCompact(u.botReplies))));
    var replySub = u.userMessages > 0
      ? tr('收到 ' + formatCompact(u.userMessages) + ' 条', formatCompact(u.userMessages) + ' in')
      : (u.invocations > 0 ? tr('调用 ' + formatCompact(u.invocations) + ' 次', formatCompact(u.invocations) + ' runs') : '');
    if (replySub) repliesItem.appendChild(el('span', 'ob-health-usage-sub', replySub));
    repliesItem.title = tr('累计发言（Bot 回复）' + formatExact(u.botReplies) + ' 次 · 收到用户消息 ' +
      formatExact(u.userMessages) + ' 条 · 记录调用 ' + formatExact(u.invocations) + ' 次',
      'Bot replies: ' + formatExact(u.botReplies) + ' · User messages: ' + formatExact(u.userMessages) +
      ' · Invocations: ' + formatExact(u.invocations));

    var tokenItem = el('div', 'ob-health-usage-item');
    tokenItem.dataset.metric = 'tokens';
    tokenItem.appendChild(el('span', 'ob-health-usage-label', 'Token'));
    if (u.meteredRuns > 0) {
      tokenItem.appendChild(el('strong', 'ob-health-usage-val', formatCompact(u.totalTokens)));
      tokenItem.appendChild(el('span', 'ob-health-usage-sub',
        tr('入 ' + formatCompact(u.inputTokens) + ' · 出 ' + formatCompact(u.outputTokens),
          'in ' + formatCompact(u.inputTokens) + ' · out ' + formatCompact(u.outputTokens))));
      tokenItem.title = tr('累计 Token ' + formatExact(u.totalTokens) + '（输入 ' + formatExact(u.inputTokens) +
        ' · 输出 ' + formatExact(u.outputTokens) +
        (u.cachedTokens ? ' · 缓存命中 ' + formatExact(u.cachedTokens) : '') +
        ' · 已计量 ' + formatExact(u.meteredRuns) + ' 次调用）',
        'Total tokens: ' + formatExact(u.totalTokens) + ' (in ' + formatExact(u.inputTokens) +
        ' · out ' + formatExact(u.outputTokens) + ' · ' + formatExact(u.meteredRuns) + ' metered runs)');
    } else if (u.botReplies > 0 || u.invocations > 0) {
      tokenItem.classList.add('is-muted');
      tokenItem.appendChild(el('strong', 'ob-health-usage-val', tr('未上报', 'Unreported')));
      tokenItem.title = tr('该 Bot 已有对话/调用记录，但所用执行器（如 CLI 订阅或早期会话）未返回 Token 计量数据',
        'Conversations exist, but the executor did not report token counts');
    } else {
      tokenItem.classList.add('is-muted');
      tokenItem.appendChild(el('strong', 'ob-health-usage-val', '0'));
      tokenItem.title = tr('尚无对话或 Token 消耗记录', 'No conversations or token usage yet');
    }

    strip.appendChild(repliesItem);
    strip.appendChild(tokenItem);
    if (u.topPartner && u.topPartner.name) {
      var partnerRow = u.topPartner.botId
        ? state.rows.find(function (item) { return item.id === u.topPartner.botId; })
        : null;
      var partnerNode = partnerRow
        ? button('', 'ob-health-partner ob-health-partner-jump')
        : el('div', 'ob-health-partner');
      if (partnerRow) partnerNode.textContent = '';
      partnerNode.dataset.partnerBotId = u.topPartner.botId;
      partnerNode.appendChild(el('span', 'ob-health-usage-label', tr('常搭档', 'Top peer')));
      partnerNode.appendChild(renderMiniAvatar(partnerRow || u.topPartner, identities));
      partnerNode.appendChild(el('strong', 'ob-health-partner-name', partnerRow ? partnerRow.name : u.topPartner.name));
      var pBits = [];
      if (u.topPartner.chatRooms > 0) pBits.push(tr('群聊 ' + u.topPartner.chatRooms + ' 场', u.topPartner.chatRooms + ' rooms'));
      if (u.topPartner.delegations > 0) pBits.push(tr('协作 ' + u.topPartner.delegations + ' 次', u.topPartner.delegations + ' tasks'));
      if (u.partnerCount > 1) pBits.push(tr('共 ' + u.partnerCount + ' 位伙伴', u.partnerCount + ' peers'));
      if (pBits.length) partnerNode.appendChild(el('span', 'ob-health-usage-sub', pBits.join(' · ')));
      if (partnerRow) {
        partnerNode.appendChild(el('span', 'ob-health-partner-arrow', '→'));
        partnerNode.setAttribute('aria-label', tr('定位常搭档 Bot：' + partnerRow.name, 'Locate peer Bot: ' + partnerRow.name));
        partnerNode.addEventListener('click', function () { spotlightBot(partnerRow.id); });
      }
      var peerDisplayName = partnerRow ? partnerRow.name : u.topPartner.name;
      partnerNode.title = tr('最常同场群聊或任务协作的 Bot：' + peerDisplayName +
        '（群聊/会议 ' + u.topPartner.chatRooms + ' 场、发言 ' + u.topPartner.chatTurns + ' 次、任务派单 ' + u.topPartner.delegations + ' 次' +
        (partnerRow ? ' · 点击定位到该 Bot 卡片' : '') + '）',
        'Top peer Bot: ' + peerDisplayName);
      strip.appendChild(partnerNode);
    }
    return strip;
  }

  function renderDetail(row) {
    var detail = el('div', 'ob-health-detail');
    detail.id = 'ob-health-detail-' + row.id;
    detail.hidden = !state.expanded[row.id];

    var u = usageOf(row);
    var usageBox = el('section', 'ob-health-detail-section ob-health-detail-usage');
    var usageHead = el('div', 'ob-health-detail-head');
    usageHead.appendChild(el('h4', 'ob-health-detail-title', tr('会话与 Token 统计', 'Conversation & token stats')));
    var usageRight = el('div', 'ob-health-detail-actions');
    usageRight.appendChild(el('span', 'ob-health-detail-score',
      u.lastActiveAt ? tr('最近活跃：' + timeAgo(u.lastActiveAt), 'Last active: ' + timeAgo(u.lastActiveAt))
        : tr('暂无对话记录', 'No activity yet')));
    if (!row.external && typeof root.OpenBotSelectBotFromHealth === 'function') {
      var jumpChat = button(tr('去对话', 'Open chat'), 'ob-health-btn ob-health-detail-btn ob-health-jump-chat');
      jumpChat.addEventListener('click', function () {
        closeDialog({ restoreFocus: false });
        root.OpenBotSelectBotFromHealth(row.id);
      });
      usageRight.appendChild(jumpChat);
    }
    if (root.OpenBotOrgWorkspaces && typeof root.OpenBotOrgWorkspaces.open === 'function') {
      var jumpDash = button(tr('协作分析', 'Analytics'), 'ob-health-btn ob-health-detail-btn ob-health-jump-dashboard');
      jumpDash.addEventListener('click', function () {
        var openerEl = focusBefore || null;
        closeDialog({ restoreFocus: false });
        root.OpenBotOrgWorkspaces.open({ view: 'dashboard', botId: row.id, opener: openerEl });
      });
      usageRight.appendChild(jumpDash);
    }
    usageHead.appendChild(usageRight);
    usageBox.appendChild(usageHead);
    var usageGrid = el('div', 'ob-health-detail-usage-grid');
    var addStatCell = function (label, val, note) {
      var cell = el('div', 'ob-health-detail-stat');
      cell.appendChild(el('span', 'ob-health-detail-stat-label', label));
      cell.appendChild(el('strong', 'ob-health-detail-stat-val', val));
      if (note) cell.appendChild(el('span', 'ob-health-detail-stat-note', note));
      usageGrid.appendChild(cell);
    };
    addStatCell(tr('发言次数（Bot 回复）', 'Bot replies'), tr(formatExact(u.botReplies) + ' 次', formatExact(u.botReplies)),
      tr('收到用户消息 ' + formatExact(u.userMessages) + ' 条 · 共 ' + formatExact(u.totalMessages) + ' 条消息',
        formatExact(u.userMessages) + ' user msgs · ' + formatExact(u.totalMessages) + ' total'));
    addStatCell(tr('执行调用与计量', 'Invocations'), tr(formatExact(u.invocations) + ' 次', formatExact(u.invocations)),
      tr('其中 ' + formatExact(u.meteredRuns) + ' 次上报了 Token 明细',
        formatExact(u.meteredRuns) + ' runs reported token counts'));
    addStatCell(tr('累计总 Token', 'Total tokens'),
      u.meteredRuns > 0 ? formatExact(u.totalTokens) : ((u.botReplies > 0 || u.invocations > 0) ? tr('未上报', 'Unreported') : '0'),
      u.meteredRuns > 0
        ? tr('输入 ' + formatExact(u.inputTokens) + ' · 输出 ' + formatExact(u.outputTokens) +
            (u.cachedTokens ? ' · 缓存命中 ' + formatExact(u.cachedTokens) : ''),
            'In ' + formatExact(u.inputTokens) + ' · Out ' + formatExact(u.outputTokens))
        : tr('仅统计模型服务真实返回的 Token 数值', 'Counts actual provider-reported tokens only'));
    addStatCell(tr('常互动 Bot（群聊 / 协作）', 'Top peer Bot'),
      u.topPartner ? u.topPartner.name : tr('暂无', 'None yet'),
      u.topPartner
        ? tr('共 ' + formatExact(u.partnerCount) + ' 位伙伴 · 群聊 ' + formatExact(u.topPartner.chatRooms) +
            ' 场 · 协作派单 ' + formatExact(u.topPartner.delegations) + ' 次',
            formatExact(u.partnerCount) + ' peers · ' + formatExact(u.topPartner.chatRooms) + ' rooms · ' +
            formatExact(u.topPartner.delegations) + ' delegations')
        : tr('尚无群聊同场或跨 Bot 派单记录', 'No multi-Bot room or delegation records yet'));
    usageBox.appendChild(usageGrid);
    detail.appendChild(usageBox);

    LAYERS.forEach(function (id) {
      var value = layer(row, id);
      var section = el('section', 'ob-health-detail-section');
      var head = el('div', 'ob-health-detail-head');
      head.appendChild(el('h4', 'ob-health-detail-title', LAYER_LABEL[id]));
      var score = Number.isFinite(value.score) ? String(value.score) : '—';
      head.appendChild(el('span', 'ob-health-detail-score', score + ' · ' + (STATUS[value.status] || value.status)));
      section.appendChild(head);
      (CHECK_ORDER[id] || []).forEach(function (checkId) {
        var found = checkOf(row, checkId);
        if (found) section.appendChild(renderCheck(found));
      });
      detail.appendChild(section);
    });
    return detail;
  }

  function safeColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#5b8cff';
  }

  function renderAvatar(row, identities) {
    var wrap = el('span', 'ob-health-avatar');
    wrap.setAttribute('aria-hidden', 'true');
    var avatars = root.OpenBotAvatars;
    if (avatars && typeof avatars.markup === 'function') {
      var pose = row && row.status === 'checking' ? 'thinking' : 'idle';
      wrap.innerHTML = avatars.markup(row && row.avatar, safeColor(row && row.color), {
        size: 'list',
        pose: pose,
        identity: identities && row ? identities.get(row.id) : undefined,
      });
      return wrap;
    }
    var fallback = el('span', 'ob-health-avatar-fallback',
      Array.from(String((row && (row.name || row.id)) || '?').trim())[0] || 'B');
    fallback.style.background = safeColor(row && row.color);
    wrap.appendChild(fallback);
    return wrap;
  }

  function renderCard(row, identities) {
    var card = el('article', 'ob-health-card');
    card.dataset.botId = row.id;
    card.dataset.status = row.status;
    card.dataset.overall = baseStatus(row);
    card.dataset.cooling = isCooling(row) ? '1' : '0';
    if (state.expanded[row.id]) card.classList.add('is-expanded');

    var head = el('div', 'ob-health-card-head');
    head.appendChild(renderAvatar(row, identities));
    var identity = el('div', 'ob-health-identity');
    identity.appendChild(el('h3', 'ob-health-name', row.name));
    var meta = [
      row.inherited ? tr('默认配置', 'default') : row.providerId || tr('未选服务', 'no provider'),
      row.model || tr('未选模型', 'no model'),
      row.harness ? 'harness: ' + row.harness : '',
    ].filter(Boolean).join(' · ');
    identity.appendChild(el('p', 'ob-health-meta', meta));
    var status = el('span', 'ob-health-status ob-health-status-' + (row.status === 'stale' ? 'stale' : baseStatus(row)),
      displayStatus(row));
    head.appendChild(identity);
    head.appendChild(status);
    card.appendChild(head);

    var layers = el('div', 'ob-health-layers');
    LAYERS.forEach(function (id) { layers.appendChild(renderLayerSegment(row, id)); });
    card.appendChild(layers);
    card.appendChild(renderUsageStrip(row, identities));

    var issue = issueText(row);
    if (issue) card.appendChild(el('p', 'ob-health-issue', issue));

    var bits = [];
    if (row.sharedWith > 1) bits.push(tr('共享 ×' + row.sharedWith, 'Shared ×' + row.sharedWith));
    if (isCooling(row)) {
      var seconds = Math.max(1, Math.ceil((row.restUntil - Date.now()) / 1000));
      bits.push(tr('冷却 ' + seconds + 's', 'Cooling ' + seconds + 's'));
    }
    var hello = checkOf(row, 'hello');
    var tools = checkOf(row, 'tools');
    if (hello && hello.ms) bits.push(tr('你好 ' + elapsed(hello.ms), 'Hello ' + elapsed(hello.ms)));
    if (tools && tools.ms) bits.push(tr('工具 ' + elapsed(tools.ms), 'Tools ' + elapsed(tools.ms)));
    if (row.checkedAt) bits.push(timeAgo(row.checkedAt));
    var foot = el('div', 'ob-health-card-foot');
    foot.appendChild(el('div', 'ob-health-foot-meta', bits.join(' · ') || tr('尚未检测', 'Not checked')));
    var actions = el('div', 'ob-health-card-actions');
    var expand = button(state.expanded[row.id] ? tr('收起', 'Hide') : tr('详情', 'Details'), 'ob-health-btn ob-health-expand');
    expand.setAttribute('aria-expanded', state.expanded[row.id] ? 'true' : 'false');
    expand.setAttribute('aria-controls', 'ob-health-detail-' + row.id);
    var run = button(row.status === 'checking' ? tr('检测中…', 'Checking…') : isCooling(row) ? tr('强制重试', 'Retry now') : tr('检测', 'Check'),
      'ob-health-btn ob-health-card-run');
    run.disabled = !canCheck(row) || state.running > 0 || row.status === 'checking';
    if (isCooling(row)) run.title = tr('上次被限流或服务异常，冷却期内批量检测会跳过；点击可强制重试一次。',
      'The last check was rate-limited or the provider failed; bulk checks skip it until cooldown ends. Click to retry once.');
    expand.addEventListener('click', function () {
      state.expanded[row.id] = !state.expanded[row.id];
      card.classList.toggle('is-expanded', state.expanded[row.id]);
      var details = document.getElementById('ob-health-detail-' + row.id);
      if (details) details.hidden = !state.expanded[row.id];
      expand.textContent = state.expanded[row.id] ? tr('收起', 'Hide') : tr('详情', 'Details');
      expand.setAttribute('aria-expanded', state.expanded[row.id] ? 'true' : 'false');
    });
    run.addEventListener('click', function () { runQueue([row], { force: true }); });
    actions.appendChild(expand);
    actions.appendChild(run);
    foot.appendChild(actions);
    card.appendChild(foot);
    card.appendChild(renderDetail(row));
    return card;
  }

  function matchesFilter(row) {
    if (state.focusBotId && row.id !== state.focusBotId) return false;
    if (state.filter === 'issues') return ['unhealthy', 'degraded'].includes(baseStatus(row));
    if (state.filter === 'model') return ['unhealthy', 'degraded'].includes(layer(row, 'model').status);
    if (state.filter === 'harness') return ['unhealthy', 'degraded'].includes(layer(row, 'harness').status);
    if (state.filter === 'unverified') return baseStatus(row) === 'unverified';
    if (state.filter === 'cooling') return isCooling(row);
    return true;
  }

  function matchesSearch(row) {
    var query = String(state.search || '').trim().toLocaleLowerCase();
    if (!query) return true;
    var u = usageOf(row);
    var spaceNames = u.spaces.map(function (space) { return space.name; });
    return [row.name, row.id, row.providerId, row.model, row.harness,
      u.topPartner && u.topPartner.name, displayStatus(row)].concat(spaceNames)
      .filter(Boolean).join(' ').toLocaleLowerCase().includes(query);
  }

  function renderViews() {
    if (!dom.views) return;
    dom.views.textContent = '';
    VIEWS.forEach(function (view) {
      var node = button(view.label, 'ob-health-view');
      node.dataset.view = view.id;
      node.setAttribute('aria-pressed', state.view === view.id ? 'true' : 'false');
      if (state.view === view.id) node.classList.add('is-active');
      node.addEventListener('click', function () {
        if (state.view === view.id) return;
        state.view = view.id;
        persistView();
        if (dom.body) dom.body.scrollTop = 0;
        if (state.view === 'list' && Date.now() - office.readAt > 15000) loadOfficeAvailability();
        render();
      });
      dom.views.appendChild(node);
    });
  }

  function renderFilters() {
    if (!dom.filters) return;
    dom.filters.textContent = '';
    FILTERS.forEach(function (filter) {
      var node = button(filter.label, 'ob-health-filter');
      node.dataset.filter = filter.id;
      node.setAttribute('aria-pressed', state.filter === filter.id ? 'true' : 'false');
      if (state.filter === filter.id) node.classList.add('is-active');
      node.addEventListener('click', function () {
        state.filter = filter.id;
        if (dom.body) dom.body.scrollTop = 0;
        render();
      });
      dom.filters.appendChild(node);
    });
    if (dom.sorts) {
      dom.sorts.textContent = '';
      SORTS.forEach(function (sortOpt) {
        var sbtn = button(sortOpt.label, 'ob-health-sort');
        sbtn.dataset.sort = sortOpt.id;
        sbtn.setAttribute('aria-pressed', state.sort === sortOpt.id ? 'true' : 'false');
        if (state.sort === sortOpt.id) sbtn.classList.add('is-active');
        sbtn.addEventListener('click', function () {
          state.sort = sortOpt.id;
          if (dom.body) dom.body.scrollTop = 0;
          render();
        });
        dom.sorts.appendChild(sbtn);
      });
    }
  }

  function render() {
    if (!dom.body) return;
    renderSummary();
    renderViews();
    renderFilters();
    dom.body.textContent = '';
    if (state.error) {
      dom.body.appendChild(el('p', 'ob-health-error', state.error));
      return;
    }
    if (state.loading && !state.rows.length) {
      dom.body.appendChild(el('p', 'ob-health-empty', tr('正在读取 Bot 列表…', 'Loading Bots…')));
      return;
    }
    if (!state.rows.length) {
      dom.body.appendChild(el('p', 'ob-health-empty', tr('还没有 Bot。', 'No Bots yet.')));
      return;
    }
    var rows = sortedRows(state.rows.filter(function (row) { return matchesFilter(row) && matchesSearch(row); }));
    if (!rows.length) {
      dom.body.appendChild(el('p', 'ob-health-empty', tr('没有符合当前筛选的 Bot。', 'No Bots match this filter.')));
    } else {
      var identities = root.OpenBotAvatars && typeof root.OpenBotAvatars.sidebarIdentities === 'function'
        ? root.OpenBotAvatars.sidebarIdentities(state.rows)
        : null;
      if (state.view === 'list') {
        dom.body.appendChild(renderList(rows, identities));
      } else {
        var grid = el('div', 'ob-health-grid');
        rows.forEach(function (row) { grid.appendChild(renderCard(row, identities)); });
        dom.body.appendChild(grid);
      }
    }
    dom.runAll.disabled = state.running > 0 || !state.rows.some(canCheck);
    dom.runIssues.disabled = state.running > 0 || !state.rows.some(function (row) {
      return canCheck(row) && baseStatus(row) !== 'healthy';
    });
  }

  function openCardFor(botId) {
    if (state.view !== 'cards') {
      state.view = 'cards';
      persistView();
      renderViews();
    }
    render();
    spotlightBot(botId);
  }

  var LIST_COLUMNS = [
    { id: 'bot', label: tr('Bot', 'Bot') },
    { id: 'status', label: tr('状态', 'Status'), sort: 'status' },
    { id: 'replies', label: tr('发言', 'Replies'), sort: 'replies' },
    { id: 'tokens', label: 'Token', sort: 'tokens' },
    { id: 'partner', label: tr('常搭档', 'Top peer'), sort: 'partners' },
    { id: 'spaces', label: tr('空间', 'Spaces') },
    { id: 'office', label: tr('办公室', 'Office') },
    { id: 'recent', label: tr('最近活跃', 'Last active'), sort: 'recent' },
    { id: 'actions', label: '' },
  ];

  function spaceRoleLabel(role) {
    if (role === 'leader') return tr('负责', 'Lead');
    if (role === 'member') return tr('成员', 'Member');
    return tr('参与', 'Guest');
  }

  function renderSpacesCell(row) {
    var u = usageOf(row);
    var cell = el('td', 'ob-health-cell-spaces');
    if (!u.spaces.length) {
      cell.appendChild(el('span', 'ob-health-cell-empty', '—'));
      cell.title = tr('尚无空间归属或空间内活动记录', 'No space membership or activity recorded yet');
      return cell;
    }
    var lines = el('div', 'ob-health-cell-spacebits');
    u.spaces.forEach(function (space) {
      var bit = el('span', 'ob-health-spacebit ob-health-spacebit-' + space.role);
      bit.appendChild(el('span', 'ob-health-spacebit-role', spaceRoleLabel(space.role)));
      bit.appendChild(el('span', 'ob-health-spacebit-name', space.name));
      var activity = space.invocations + space.replies;
      if (activity > 0) bit.appendChild(el('span', 'ob-health-spacebit-count', formatCompact(activity)));
      var detail = tr((space.role === 'leader' ? '负责空间' : space.role === 'member' ? '成员空间' : '参与空间') + '：' + space.name +
        '（调用 ' + formatExact(space.invocations) + ' 次 · 发言 ' + formatExact(space.replies) + ' 次' +
        (space.lastActiveAt ? ' · 最近 ' + timeAgo(space.lastActiveAt) : '') + '）',
        'Space: ' + space.name);
      bit.title = detail;
      lines.appendChild(bit);
    });
    cell.appendChild(lines);
    if (u.spaceCount > u.spaces.length) {
      cell.appendChild(el('span', 'ob-health-cell-sub',
        tr('共 ' + u.spaceCount + ' 个空间', u.spaceCount + ' spaces')));
    }
    return cell;
  }

  function renderOfficeCell(row) {
    var cell = el('td', 'ob-health-cell-office');
    var presence = officePresence(row);
    var route = officeRoute(row);
    if (presence) {
      var who = el('span', 'ob-health-officepresence ob-health-presence-' + presence.status);
      who.appendChild(el('span', 'ob-health-presencedot'));
      who.appendChild(el('span', 'ob-health-presencetext', presenceLabel(presence.status) +
        (presence.activeCount > 0 ? ' ×' + presence.activeCount : '')));
      who.title = tr('与像素办公室同一实时状态：' + presenceLabel(presence.status),
        'Same live projection as the pixel office: ' + presenceLabel(presence.status));
      cell.appendChild(who);
    }
    if (route) {
      var light = ['on', 'dim', 'off'].includes(route.light) ? route.light : 'unknown';
      var line = el('span', 'ob-health-officelight ob-health-light-' + light);
      line.appendChild(el('span', 'ob-health-lightdot'));
      line.appendChild(el('span', 'ob-health-lighttext', LIGHT_LABEL[light]));
      var remaining = route.quota && Number.isFinite(route.quota.remainingPercent)
        ? Math.round(route.quota.remainingPercent) : null;
      line.title = tr('办公室工位路线灯：' + LIGHT_LABEL[light] +
        (remaining !== null ? ' · 剩余额度 ' + remaining + '%' : ''),
        'Office route light: ' + light);
      var quota = route.quota && typeof route.quota.state === 'string' ? route.quota.state : '';
      if (quota && quota !== 'unknown') line.title += ' · ' + quota;
      cell.appendChild(line);
    }
    if (!presence && !route) cell.appendChild(el('span', 'ob-health-cell-empty', '—'));
    return cell;
  }

  function renderListRow(row, identities) {
    var u = usageOf(row);
    var rowEl = el('tr', 'ob-health-listrow');
    rowEl.dataset.botId = row.id;
    rowEl.dataset.status = row.status;
    rowEl.dataset.overall = baseStatus(row);
    if (state.focusBotId === row.id) rowEl.classList.add('is-focus');

    var botCell = el('td', 'ob-health-cell-bot');
    botCell.appendChild(renderAvatar(row, identities));
    var botText = el('div', 'ob-health-cell-bottext');
    botText.appendChild(el('span', 'ob-health-cell-name', row.name));
    botText.appendChild(el('span', 'ob-health-cell-meta', [
      row.inherited ? tr('默认配置', 'default') : row.providerId || tr('未选服务', 'no provider'),
      row.model || tr('未选模型', 'no model'),
    ].filter(Boolean).join(' · ')));
    botCell.appendChild(botText);
    botCell.title = tr('打开 ' + row.name + ' 的卡片详情', 'Open card details for ' + row.name);
    botCell.addEventListener('click', function () { openCardFor(row.id); });
    rowEl.appendChild(botCell);

    var statusCell = el('td', 'ob-health-cell-status ob-health-cellstatus-' + (row.status === 'stale' ? 'stale' : baseStatus(row)));
    statusCell.appendChild(el('span', 'ob-health-statusdot'));
    statusCell.appendChild(el('span', 'ob-health-cellstatuslabel', displayStatus(row)));
    if (Number.isFinite(row.score)) statusCell.appendChild(el('span', 'ob-health-cellstatusscore', String(row.score)));
    rowEl.appendChild(statusCell);

    var repliesCell = el('td', 'ob-health-cell-num');
    repliesCell.appendChild(el('strong', 'ob-health-cellnumval', formatCompact(u.botReplies)));
    if (u.userMessages > 0) {
      repliesCell.appendChild(el('span', 'ob-health-cell-sub',
        tr('收 ' + formatCompact(u.userMessages), formatCompact(u.userMessages) + ' in')));
    }
    repliesCell.title = tr('累计发言 ' + formatExact(u.botReplies) + ' 次 · 收到消息 ' + formatExact(u.userMessages) + ' 条',
      'Replies: ' + formatExact(u.botReplies) + ' · User messages: ' + formatExact(u.userMessages));
    rowEl.appendChild(repliesCell);

    var tokenCell = el('td', 'ob-health-cell-num');
    if (u.meteredRuns > 0) {
      tokenCell.appendChild(el('strong', 'ob-health-cellnumval', formatCompact(u.totalTokens)));
      tokenCell.appendChild(el('span', 'ob-health-cell-sub',
        tr('入 ' + formatCompact(u.inputTokens) + ' · 出 ' + formatCompact(u.outputTokens),
          'in ' + formatCompact(u.inputTokens) + ' · out ' + formatCompact(u.outputTokens))));
      tokenCell.title = tr('累计 Token ' + formatExact(u.totalTokens) + '（已计量 ' + formatExact(u.meteredRuns) + ' 次）',
        'Tokens: ' + formatExact(u.totalTokens) + ' (' + formatExact(u.meteredRuns) + ' metered runs)');
    } else {
      tokenCell.classList.add('is-muted');
      tokenCell.appendChild(el('strong', 'ob-health-cellnumval',
        (u.botReplies > 0 || u.invocations > 0) ? tr('未上报', 'Unreported') : '0'));
      tokenCell.title = tr('该 Bot 暂无模型接口上报的 Token 明细', 'No provider-reported token details yet');
    }
    rowEl.appendChild(tokenCell);

    var partnerCell = el('td', 'ob-health-cell-partner');
    if (u.topPartner && u.topPartner.name) {
      partnerCell.appendChild(el('span', 'ob-health-cellpartnername', u.topPartner.name));
      var bits = [];
      if (u.topPartner.delegations > 0) bits.push(tr('协作 ' + u.topPartner.delegations, u.topPartner.delegations + ' tasks'));
      if (u.topPartner.chatRooms > 0) bits.push(tr('群聊 ' + u.topPartner.chatRooms, u.topPartner.chatRooms + ' rooms'));
      if (bits.length) partnerCell.appendChild(el('span', 'ob-health-cell-sub', bits.join(' · ')));
      partnerCell.title = tr('最常搭档：' + u.topPartner.name + '（共 ' + formatExact(u.partnerCount) + ' 位伙伴）',
        'Top peer: ' + u.topPartner.name);
      if (u.topPartner.botId && state.rows.some(function (item) { return item.id === u.topPartner.botId; })) {
        partnerCell.classList.add('is-jumpable');
        partnerCell.addEventListener('click', function (event) {
          event.stopPropagation();
          spotlightBot(u.topPartner.botId);
        });
      }
    } else {
      partnerCell.appendChild(el('span', 'ob-health-cell-empty', '—'));
    }
    rowEl.appendChild(partnerCell);

    rowEl.appendChild(renderSpacesCell(row));
    rowEl.appendChild(renderOfficeCell(row));

    var recentCell = el('td', 'ob-health-cell-num ob-health-cell-recent');
    recentCell.appendChild(el('span', 'ob-health-cellrecent', u.lastActiveAt ? timeAgo(u.lastActiveAt) : '—'));
    recentCell.title = u.lastActiveAt ? tr('最近活跃：' + new Date(u.lastActiveAt).toLocaleString(), 'Last active') :
      tr('暂无活动记录', 'No activity yet');
    rowEl.appendChild(recentCell);

    var actionsCell = el('td', 'ob-health-cell-actions');
    var detail = button(tr('详情', 'Details'), 'ob-health-btn ob-health-listdetail');
    detail.addEventListener('click', function () { openCardFor(row.id); });
    actionsCell.appendChild(detail);
    rowEl.appendChild(actionsCell);
    return rowEl;
  }

  function renderList(rows, identities) {
    var wrap = el('div', 'ob-health-listwrap');
    var table = el('table', 'ob-health-list');
    table.setAttribute('aria-label', tr('Bot 列表视图', 'Bot list view'));
    var thead = el('thead', 'ob-health-listhead');
    var headRow = el('tr', 'ob-health-listheadrow');
    LIST_COLUMNS.forEach(function (column) {
      var th = el('th', 'ob-health-listcol', column.label);
      th.scope = 'col';
      th.dataset.col = column.id;
      if (column.sort) {
        th.classList.add('is-sortable');
        th.tabIndex = 0;
        th.setAttribute('aria-sort', state.sort === column.sort ? 'descending' : 'none');
        th.title = tr('按「' + column.label + '」排序', 'Sort by ' + column.label);
        var activate = function () {
          state.sort = column.sort;
          if (dom.body) dom.body.scrollTop = 0;
          render();
        };
        th.addEventListener('click', activate);
        th.addEventListener('keydown', function (event) {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
        });
        if (state.sort === column.sort) th.classList.add('is-active');
      }
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody', 'ob-health-listbody');
    rows.forEach(function (row) { tbody.appendChild(renderListRow(row, identities)); });
    table.appendChild(tbody);
    wrap.appendChild(table);
    wrap.appendChild(el('p', 'ob-health-listnote', tr(
      '列表与像素办公室共用同一实时在线状态投影；“空间”列为组织空间的归属与活动合计。',
      'The list shares the pixel office live presence projection; Spaces shows organization membership and activity.')));
    return wrap;
  }

  function setProgress(text) {
    if (dom.progress) dom.progress.textContent = text || '';
  }

  function applyResult(botId, health) {
    var row = state.rows.find(function (item) { return item.id === botId; });
    if (!row) return;
    row.status = health.status;
    row.overall = health.overall || health.status;
    row.stale = Boolean(health.stale);
    row.score = health.score;
    row.layers = health.layers || row.layers;
    row.bottleneck = health.bottleneck || null;
    row.detailCode = health.detailCode || '';
    row.checks = health.checks || [];
    row.sample = health.sample || '';
    row.checkedAt = health.checkedAt || Date.now();
    row.expiresAt = health.expiresAt || null;
    row.restUntil = health.restUntil || 0;
    row.cooling = Boolean(health.cooling);
    row.identityKey = health.identityKey || row.identityKey;
  }

  function runQueue(rows, options) {
    options = options || {};
    var force = options.force === true;
    var candidates = (rows || []).filter(canCheck);
    var targets = candidates.filter(function (row) { return force || !isCooling(row); });
    var skipped = candidates.length - targets.length;
    if (!targets.length) {
      if (skipped) setProgress(tr('有 ' + skipped + ' 个配置在限流冷却中；可点单个 Bot 的“强制重试”。',
        skipped + ' configurations are cooling down; use Retry now on one Bot to force a check.'));
      return;
    }
    if (state.running > 0) return;
    var index = 0;
    var done = 0;
    setProgress(tr('准备检测 ' + targets.length + ' 个 Bot' + (skipped ? '，跳过 ' + skipped + ' 个冷却中的配置' : '') + '…',
      'Preparing ' + targets.length + ' Bots' + (skipped ? ', skipping ' + skipped + ' cooling' : '') + '…'));
    function next() {
      if (index >= targets.length) return;
      var row = targets[index++];
      state.running += 1;
      row.status = 'checking';
      render();
      setProgress(tr('正在检测 ' + row.name + '（' + (done + 1) + '/' + targets.length + '）',
        'Checking ' + row.name + ' (' + (done + 1) + '/' + targets.length + ')'));
      root.grokbot.botHealthCheck(row.id, { force: force }).then(function (result) {
        if (result && result.health) applyResult(row.id, result.health);
        else {
          row.status = 'unchecked';
          row.overall = 'unchecked';
        }
      }).catch(function () {
        row.status = 'unchecked';
        row.overall = 'unchecked';
      }).then(function () {
        state.running -= 1;
        done += 1;
        render();
        if (done >= targets.length) setProgress(tr('本轮检测完成：' + done + ' 个 Bot。', 'Finished: ' + done + ' Bots.'));
        next();
      });
      if (state.running < 2) next();
    }
    render();
    next();
  }

  function load() {
    state.loading = true;
    state.error = '';
    render();
    return root.grokbot.botHealthSnapshot().then(function (snapshot) {
      state.loading = false;
      if (!snapshot || snapshot.ok === false) {
        state.error = (snapshot && snapshot.message) || tr('无法读取健康状态', 'Unable to read health state');
        render();
        return;
      }
      state.rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
      state.at = snapshot.at || Date.now();
      state.warning = snapshot.warning || '';
      if (state.warning) setProgress(state.warning);
      render();
    }).catch(function (error) {
      state.loading = false;
      state.error = (error && error.message) || tr('无法读取健康状态', 'Unable to read health state');
      render();
    });
  }

  function closeDialog(options) {
    if (!dom.overlay || dom.overlay.hidden) return;
    dom.overlay.hidden = true;
    dom.overlay.setAttribute('aria-hidden', 'true');
    state.running = 0;
    var cb = onCloseCallback;
    onCloseCallback = null;
    if (typeof cb === 'function') {
      try { cb(); } catch (_) {}
    }
    var restore = !(options && options.restoreFocus === false);
    if (restore && focusBefore && typeof focusBefore.focus === 'function' && document.contains(focusBefore)) focusBefore.focus();
  }

  function ensureModal() {
    if (dom.overlay) return;
    var overlay = el('div', 'ob-health-overlay');
    overlay.id = 'ob-health-dialog';
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    var win = el('div', 'ob-health-window');
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-modal', 'true');
    win.setAttribute('aria-labelledby', 'ob-health-title');
    var header = el('div', 'ob-health-header');
    var heading = el('div', 'ob-health-heading');
    var title = el('h2', 'ob-health-title', tr('Bot 健康中心', 'Bot health center'));
    title.id = 'ob-health-title';
    heading.appendChild(title);
    heading.appendChild(el('p', 'ob-health-subtitle', tr('分别查看 Bot 绑定、Harness、模型连接及每个 Bot 的发言次数与 Token 用量统计；健康状态取最弱环节。',
      'Bot binding, Harness, model connections, and per-Bot reply & token usage statistics; weakest layer sets overall health.')));
    var close = button(tr('关闭', 'Close'), 'ob-health-close');
    close.setAttribute('aria-label', tr('关闭健康中心', 'Close health center'));
    header.appendChild(heading);
    header.appendChild(close);
    var toolbar = el('div', 'ob-health-toolbar');
    var summary = el('div', 'ob-health-summary');
    var actions = el('div', 'ob-health-actions');
    var runAll = button(tr('检测全部', 'Check all'), 'ob-health-btn ob-health-primary');
    var runIssues = button(tr('只测异常', 'Check issues'), 'ob-health-btn');
    var openDashboard = button(tr('关系与数据面板', 'Fleet dashboard'), 'ob-health-btn');
    var openOffice = button(tr('办公室', 'Office'), 'ob-health-btn');
    var refresh = button(tr('刷新', 'Refresh'), 'ob-health-btn ob-health-quiet');
    runAll.id = 'ob-health-run-all';
    runIssues.id = 'ob-health-run-issues';
    openDashboard.id = 'ob-health-open-dashboard';
    openDashboard.title = tr('打开 Bot 舰队数据面板，查看完整协作关系矩阵、互惠伙伴与趋势',
      'Open Bot fleet dashboard for full collaboration matrix, reciprocal partners, and trends');
    openOffice.id = 'ob-health-open-office';
    openOffice.title = tr('打开像素办公室，查看各 Bot 的实时工位与路线状态',
      'Open the pixel office to see live desks and route lights');
    refresh.id = 'ob-health-refresh';
    actions.appendChild(runAll);
    actions.appendChild(runIssues);
    actions.appendChild(openDashboard);
    actions.appendChild(openOffice);
    actions.appendChild(refresh);
    toolbar.appendChild(summary);
    toolbar.appendChild(actions);
    var note = el('p', 'ob-health-note', tr('共享模型配置复用检测结果，429/5xx 自动冷却 60 秒；发言次数、Token 与常搭档均读取本地真实记录，零额外请求。',
      'Shared model configs reuse check results (60s cooldown on 429/5xx); reply, token, and peer stats read local records with zero extra calls.'));
    note.title = tr('模型检测会真实调用：每个不同的“服务 + 模型 + 凭据”只发 2 次小请求（你好、工具）。共享配置复用结果；429/5xx 后冷却 60 秒，批量检测会跳过，单个 Bot 可强制重试。Harness 只做安全接线与安装探测，不自动登录或安装。',
      'Model checks make real calls: each distinct service + model + credential sends two small requests (hello, tool). Shared configurations reuse the result; 429/5xx rests for 60 seconds. Harness checks only inspect wiring and installation; they never log in or install automatically.');
    var progress = el('p', 'ob-health-progress');
    progress.setAttribute('role', 'status');
    progress.setAttribute('aria-live', 'polite');
    var controls = el('div', 'ob-health-controls');
    var views = el('div', 'ob-health-views');
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', tr('视图切换', 'View mode'));
    var search = el('input', 'ob-health-search');
    search.type = 'search';
    search.id = 'ob-health-search';
    search.placeholder = tr('搜索 Bot、模型、搭档…', 'Search Bot, model, peer…');
    search.setAttribute('aria-label', tr('搜索 Bot', 'Search Bots'));
    search.addEventListener('input', function () {
      state.search = search.value;
      render();
    });
    var filters = el('div', 'ob-health-filters');
    filters.setAttribute('role', 'group');
    filters.setAttribute('aria-label', tr('筛选 Bot', 'Filter Bots'));
    var sorts = el('div', 'ob-health-sorts');
    sorts.setAttribute('role', 'group');
    sorts.setAttribute('aria-label', tr('排序方式', 'Sort Bots'));
    controls.appendChild(views);
    controls.appendChild(search);
    controls.appendChild(filters);
    controls.appendChild(sorts);
    var body = el('div', 'ob-health-body');
    win.appendChild(header);
    win.appendChild(toolbar);
    win.appendChild(note);
    win.appendChild(progress);
    win.appendChild(controls);
    win.appendChild(body);
    overlay.appendChild(win);
    document.body.appendChild(overlay);
    dom = {
      overlay: overlay, win: win, body: body, summary: summary, progress: progress,
      filters: filters, sorts: sorts, search: search, runAll: runAll, runIssues: runIssues,
      refresh: refresh, close: close, views: views,
    };
    close.addEventListener('click', closeDialog);
    overlay.addEventListener('mousedown', function (event) { if (event.target === overlay) closeDialog(); });
    runAll.addEventListener('click', function () { runQueue(state.rows.filter(canCheck)); });
    runIssues.addEventListener('click', function () {
      runQueue(state.rows.filter(function (row) { return canCheck(row) && baseStatus(row) !== 'healthy'; }));
    });
    openDashboard.addEventListener('click', function () {
      var targetBotId = state.focusBotId || '';
      var openerEl = focusBefore || null;
      closeDialog({ restoreFocus: false });
      if (root.OpenBotOrgWorkspaces && typeof root.OpenBotOrgWorkspaces.open === 'function') {
        root.OpenBotOrgWorkspaces.open({ view: 'dashboard', botId: targetBotId, opener: openerEl });
      }
    });
    refresh.addEventListener('click', function () { loadOfficeAvailability(); load(); });
    openOffice.addEventListener('click', function () {
      var ctx = officeBridge();
      if (!ctx || typeof ctx.openOffice !== 'function') return;
      var openerEl = focusBefore || null;
      closeDialog({ restoreFocus: false });
      ctx.openOffice(openerEl);
    });
  }

  function open(options) {
    options = options || {};
    ensureModal();
    focusBefore = options.opener || document.activeElement;
    onCloseCallback = typeof options.onClose === 'function' ? options.onClose : null;
    state.focusBotId = typeof options.botId === 'string' && options.botId.length > 0 && options.botId.length <= 200
      ? options.botId : '';
    dom.overlay.hidden = false;
    dom.overlay.setAttribute('aria-hidden', 'false');
    if (dom.body) dom.body.scrollTop = 0;
    setProgress('');
    loadOfficeAvailability();
    var loaded = load();
    if (options.autoRun === 'all' || options.autoRun === 'issues') {
      var mode = options.autoRun;
      Promise.resolve(loaded).then(function () {
        if (!dom.overlay || dom.overlay.hidden) return;
        if (mode === 'issues') {
          runQueue(state.rows.filter(function (row) { return canCheck(row) && baseStatus(row) !== 'healthy'; }));
        } else {
          runQueue(state.rows.filter(canCheck));
        }
      });
    }
    if (!keyHandler) {
      keyHandler = function (event) {
        if (event.key === 'Escape' && dom.overlay && !dom.overlay.hidden) {
          event.preventDefault();
          event.stopImmediatePropagation();
          closeDialog();
        }
      };
      document.addEventListener('keydown', keyHandler);
    }
    setTimeout(function () { if (dom.close) dom.close.focus(); }, 0);
  }

  root.OpenBotHealthCenter = { open: open, close: closeDialog };
})(typeof window === 'object' ? window : this);
