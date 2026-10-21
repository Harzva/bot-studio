/* Per-Bot executor switching for the native chat header. */
(function (root) {
  'use strict';

  var callbacks = {};
  var bridge = null;
  var initialized = false;
  var observer = null;
  var header = null;
  var trigger = null;
  var overlay = null;
  var dialog = null;
  var els = {};
  var opened = false;
  var epoch = 0;
  var botId = '';
  var catalog = [];
  var defaultExecutorId = '';
  var snapshot = null;
  var selectedId = '';
  var selectedTransport = '';
  var modelDrafts = Object.create(null);
  var activeOptionId = '';
  var loading = false;
  var actionBusy = false;
  var actionError = '';
  var actionNotice = '';
  var latestTriggerKey = '';
  var reviewRunId = null;
  var subscribed = false;

  var logoFiles = {
    dsh: 'dsh.svg', pi: 'pi.svg', legacy: 'legacy.svg', codex: 'codex.svg',
    claude: 'claude.svg', gemini: 'gemini.svg', kimi: 'kimi.svg', qwen: 'qwen.svg',
    grok: 'grok.svg', agy: 'agy.svg', opencode: 'opencode.svg',
    'cursor-agent': 'cursor-agent.svg', goose: 'goose.svg', copilot: 'copilot.svg',
    amp: 'amp.svg', aider: 'aider.png', codebuddy: 'codebuddy.svg', cline: 'cline.svg'
  };

  var shortNames = {
    dsh: 'DeepSeek', pi: 'Pi', legacy: 'OpenBot',
    codex: 'Codex', claude: 'Claude', gemini: 'Gemini', kimi: 'Kimi', qwen: 'Qwen',
    grok: 'Grok', agy: 'Antigravity', opencode: 'OpenCode',
    'cursor-agent': 'Cursor', goose: 'Goose', copilot: 'Copilot', amp: 'Amp',
    aider: 'Aider', codebuddy: 'CodeBuddy', cline: 'Cline'
  };

  function t(zh, en, params) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en, params) : (root.document.documentElement.lang === 'en' ? en : zh);
  }

  function make(tag, className, text) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function callResult(promise) {
    return Promise.resolve(promise).then(function (result) {
      if (!result || result.ok !== true) {
        var error = new Error(result && result.message || t('请求未完成，请重试。', 'The request did not complete. Try again.'));
        error.code = result && result.code || 'EXECUTOR_REQUEST_FAILED';
        throw error;
      }
      return result;
    });
  }

  function activeBot() {
    try { return callbacks.getActiveBot ? callbacks.getActiveBot() : null; }
    catch (_) { return null; }
  }

  function executorIdForBot(bot) {
    if (!bot) return '';
    return bot.agent && bot.agent.id ? 'agent:' + String(bot.agent.id) : String(bot.harness || 'dsh');
  }

  function brandForId(id) {
    if (id && id.indexOf('agent:') === 0) return id.slice(6);
    return id || 'generic';
  }

  function logoFileForId(id) {
    return logoFiles[brandForId(id)] || 'generic.svg';
  }

  function logoElement(id, className) {
    var frame = make('span', className || 'ob-executor-switch-logo');
    frame.setAttribute('aria-hidden', 'true');
    var img = root.document.createElement('img');
    img.alt = '';
    img.width = 24;
    img.height = 24;
    img.decoding = 'async';
    img.src = 'assets/agent-logos/' + logoFileForId(id);
    img.addEventListener('error', function () {
      if (!img.dataset.fallback) {
        img.dataset.fallback = 'true';
        img.src = 'assets/agent-logos/generic.svg';
      } else {
        img.hidden = true;
      }
    });
    frame.appendChild(img);
    return frame;
  }

  function executorName(id, bot) {
    var entry = catalog.find(function (row) { return row.id === id; });
    if (entry && entry.name) return entry.name;
    if (id && id.indexOf('agent:') === 0) {
      var key = id.slice(6);
      return bot && bot.agent && bot.agent.name || shortNames[key] || key.replace(/[-_]/g, ' ');
    }
    return shortNames[id] || id || t('执行器', 'Executor');
  }

  var catalogDescriptionCopy = {
    dsh: ['默认执行器', 'Default executor'],
    pi: ['可选执行器', 'Optional executor'],
    legacy: ['原有工具循环', 'Original tool loop'],
    'agent:codex': ['一次性 exec 调用，使用 Codex workspace-write 沙箱；批准策略沿用本机配置',
      'One-shot exec calls in the Codex workspace-write sandbox, using local approval settings'],
    'agent:claude': ['Anthropic 官方编码 CLI，stream-json 事件流；权限由该 CLI 自身配置管理',
      'Official Anthropic coding CLI with stream-json events; permissions follow the CLI configuration'],
    'agent:gemini': ['Google 开源 CLI；此预设使用一次性命令行调用；权限由该 CLI 自身配置管理',
      'Google open-source CLI; this preset uses one-shot calls; permissions follow the CLI configuration'],
    'agent:kimi': ['Kimi Code；新建 Bot 默认公开 ACP，保留原 CLI 入口；权限由该 CLI 自身配置管理',
      'Kimi Code; new Bots default to public ACP, while the original CLI entry point remains available; permissions follow the CLI configuration'],
    'agent:qwen': ['通义千问智能体；新绑定默认 ACP，兼容原 CLI 入口；权限由该 CLI 自身配置管理',
      'Qwen agent; new bindings default to ACP, with the original CLI entry point retained; permissions follow the CLI configuration'],
    'agent:grok': ['Grok 构建型 CLI；输出解析兼容部分 JSON 事件，未声明 ACP；权限由该 CLI 自身配置管理',
      'Grok coding CLI; output parsing supports some JSON events, and ACP is not declared; permissions follow the CLI configuration'],
    'agent:agy': ['Google Antigravity 命令行智能体，使用 agy 启动；权限由该 CLI 自身配置管理',
      'Google Antigravity CLI, launched with agy; permissions follow the CLI configuration'],
    'agent:pi': ['pi-coding-agent，非交互 -p + json 输出；权限由该 CLI 自身配置管理',
      'pi-coding-agent with noninteractive -p and JSON output; permissions follow the CLI configuration'],
    'agent:opencode': ['开源编码智能体，可起 ACP 服务；权限由该 CLI 自身配置管理',
      'Open-source coding agent with ACP server support; permissions follow the CLI configuration'],
    'agent:cursor-agent': ['Cursor 的命令行智能体；权限由该 CLI 自身配置管理',
      'Cursor command-line agent; permissions follow the CLI configuration'],
    'agent:goose': ['Block 开源智能体；此预设使用一次性命令行调用；权限由该 CLI 自身配置管理',
      'Block open-source agent; this preset uses one-shot calls; permissions follow the CLI configuration'],
    'agent:copilot': ['GitHub Copilot 的命令行智能体；权限由该 CLI 自身配置管理',
      'GitHub Copilot command-line agent; permissions follow the CLI configuration'],
    'agent:amp': ['Sourcegraph 的终端智能体；权限由该 CLI 自身配置管理',
      'Sourcegraph terminal agent; permissions follow the CLI configuration'],
    'agent:aider': ['老牌结对编程 CLI，一问一答模式；权限由该 CLI 自身配置管理',
      'Pair-programming CLI using one-shot question and answer calls; permissions follow the CLI configuration'],
    'agent:codebuddy': ['腾讯 CodeBuddy 命令行智能体，通过公开 ACP 协议接入；不是 WorkBuddy 桌面；权限由该 CLI 自身配置管理',
      'Tencent CodeBuddy CLI via public ACP; separate from WorkBuddy Desktop. Permissions follow the CLI configuration'],
    'agent:cline': ['Cline CLI，通过公开 ACP 接入；权限由该 CLI 自身配置管理',
      'Cline CLI via public ACP; permissions follow the CLI configuration']
  };

  function executorDescription(row) {
    var description = row && typeof row.description === 'string' ? row.description : '';
    var copy = row && catalogDescriptionCopy[row.id];
    var isEnglish = root.OpenBotI18n
      ? root.OpenBotI18n.locale === 'en'
      : root.document.documentElement.lang === 'en';
    // Localize only exact built-in catalog copy; native/custom executor
    // descriptions remain exactly as supplied by their catalog entry.
    return isEnglish && copy && description === copy[0] ? copy[1] : description;
  }

  function makeTrigger() {
    var button = make('button', 'ob-executor-switch-trigger');
    button.type = 'button';
    button.dataset.executorSwitchTrigger = 'true';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'ob-executor-switch-overlay');
    button.setAttribute('aria-expanded', 'false');
    var logo = make('span', 'ob-executor-switch-trigger-logo');
    var name = make('span', 'ob-executor-switch-trigger-name');
    var chevron = make('span', 'ob-executor-switch-trigger-chevron');
    chevron.setAttribute('aria-hidden', 'true');
    button.appendChild(logo);
    button.appendChild(name);
    button.appendChild(chevron);
    button.addEventListener('click', open);
    return button;
  }

  function updateTrigger(bot) {
    if (!trigger || !bot) return;
    var id = executorIdForBot(bot);
    var name = executorName(id, bot);
    var label = t('执行器：{name}', 'Executor: {name}', { name: name });
    var key = id + '|' + name;
    if (latestTriggerKey !== key) {
      var logoWrap = trigger.querySelector('.ob-executor-switch-trigger-logo');
      logoWrap.replaceChildren(logoElement(id, 'ob-executor-switch-logo'));
      trigger.querySelector('.ob-executor-switch-trigger-name').textContent = shortNames[brandForId(id)] || name;
      trigger.setAttribute('aria-label', label);
      trigger.title = t('切换此 Bot 的执行器：{name}', 'Change this Bot’s executor: {name}', { name: name });
      latestTriggerKey = key;
    }
    trigger.setAttribute('aria-expanded', opened ? 'true' : 'false');
  }

  function mountTrigger(bot) {
    if (!header || !bot || !bridge || typeof bridge.listExecutors !== 'function' ||
        typeof bridge.inspectExecutor !== 'function' || typeof bridge.switchExecutor !== 'function') return;
    if (!trigger || !trigger.isConnected) {
      trigger = makeTrigger();
      latestTriggerKey = '';
    }
    var identity = header.querySelector('.header-identity');
    if (identity && trigger.parentElement !== header) identity.insertAdjacentElement('afterend', trigger);
    else if (!identity && trigger.parentElement !== header) header.appendChild(trigger);
    updateTrigger(bot);
  }

  function activeSession(token, requestedBotId) {
    var current = activeBot();
    return opened && token === epoch && botId === requestedBotId && current && current.id === requestedBotId;
  }

  function makeDialog() {
    overlay = make('div', 'ob-executor-switch-overlay');
    overlay.id = 'ob-executor-switch-overlay';
    overlay.hidden = true;
    overlay.dataset.executorSwitchOverlay = 'true';
    dialog = make('section', 'ob-executor-switch-dialog');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'ob-executor-switch-title');
    dialog.setAttribute('aria-describedby', 'ob-executor-switch-description');
    overlay.appendChild(dialog);

    var top = make('div', 'ob-executor-switch-top');
    var heading = make('div', 'ob-executor-switch-heading');
    var title = make('h2', '', t('切换执行器', 'Switch executor'));
    title.id = 'ob-executor-switch-title';
    var description = make('p', '', t('切换只更改此 Bot 的执行器，聊天和工作文件仍属于这个 Bot。', 'Switching changes this Bot’s executor. Its chat and work files stay with this Bot.'));
    description.id = 'ob-executor-switch-description';
    heading.appendChild(title);
    heading.appendChild(description);
    var close = make('button', 'ob-executor-switch-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('关闭', 'Close'));
    close.dataset.executorSwitchClose = 'true';
    close.addEventListener('click', function () { closeDialog(true); });
    top.appendChild(heading);
    top.appendChild(close);
    dialog.appendChild(top);

    var status = make('div', 'ob-executor-switch-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    els.status = status;
    dialog.appendChild(status);

    var searchGroup = make('div', 'ob-executor-switch-search-group');
    var searchLabel = make('label', '', t('查找执行器', 'Find an executor'));
    searchLabel.htmlFor = 'ob-executor-switch-search';
    var search = make('input', 'ob-executor-switch-search');
    search.type = 'search';
    search.id = 'ob-executor-switch-search';
    search.autocomplete = 'off';
    search.placeholder = t('搜索名称或 ID', 'Search by name or ID');
    search.dataset.executorSwitchSearch = 'true';
    search.addEventListener('input', function () { renderOptions(); });
    search.addEventListener('keydown', onSearchKeydown);
    searchGroup.appendChild(searchLabel);
    searchGroup.appendChild(search);
    dialog.appendChild(searchGroup);
    els.search = search;

    var list = make('div', 'ob-executor-switch-options');
    list.id = 'ob-executor-switch-options';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', t('可用执行器', 'Executors'));
    list.dataset.executorSwitchOptions = 'true';
    list.addEventListener('click', onOptionClick);
    list.addEventListener('pointerover', onOptionPointerOver);
    els.options = list;
    dialog.appendChild(list);
    var empty = make('div', 'ob-executor-switch-empty', t('没有匹配的执行器。', 'No matching executors.'));
    empty.hidden = true;
    els.empty = empty;
    dialog.appendChild(empty);

    var error = make('div', 'ob-executor-switch-error');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    var errorText = make('span', 'ob-executor-switch-error-text');
    var retry = make('button', 'ob-executor-switch-text-button', t('重试', 'Retry'));
    retry.type = 'button';
    retry.dataset.executorSwitchRetry = 'true';
    retry.addEventListener('click', retryLoad);
    error.appendChild(errorText);
    error.appendChild(retry);
    els.error = error;
    els.errorText = errorText;
    els.retry = retry;
    dialog.appendChild(error);

    var settings = make('div', 'ob-executor-switch-settings');
    els.settings = settings;
    var transportGroup = make('div', 'ob-executor-switch-field');
    var transportLabel = make('label', '', t('协议', 'Protocol'));
    transportLabel.htmlFor = 'ob-executor-switch-transport';
    var transport = make('select', 'ob-executor-switch-select');
    transport.id = 'ob-executor-switch-transport';
    transport.dataset.executorSwitchTransport = 'true';
    transport.addEventListener('change', onTransportChange);
    transportGroup.appendChild(transportLabel);
    transportGroup.appendChild(transport);
    els.transportGroup = transportGroup;
    els.transport = transport;
    settings.appendChild(transportGroup);

    var modelGroup = make('div', 'ob-executor-switch-field');
    var modelLabel = make('label', '', t('模型 ID', 'Model ID'));
    modelLabel.htmlFor = 'ob-executor-switch-model';
    var model = make('input', 'ob-executor-switch-model');
    model.id = 'ob-executor-switch-model';
    model.type = 'text';
    model.autocomplete = 'off';
    model.spellcheck = false;
    model.maxLength = 120;
    model.placeholder = t('输入当前 API 配置中的模型 ID', 'Enter a model ID from the current API configuration');
    model.dataset.executorSwitchModel = 'true';
    model.addEventListener('input', onModelInput);
    modelGroup.appendChild(modelLabel);
    modelGroup.appendChild(model);
    els.modelGroup = modelGroup;
    els.model = model;
    settings.appendChild(modelGroup);
    dialog.appendChild(settings);

    var running = make('div', 'ob-executor-switch-running');
    running.hidden = true;
    var runningCopy = make('span', '', t('此 Bot 仍有一轮执行中。先停止本轮，再单独确认切换。', 'This Bot still has a turn running. Stop the turn, then confirm the switch separately.'));
    var stop = make('button', 'ob-executor-switch-stop', t('停止本轮', 'Stop this turn'));
    stop.type = 'button';
    stop.dataset.executorSwitchStop = 'true';
    stop.addEventListener('click', stopTurn);
    running.appendChild(runningCopy);
    running.appendChild(stop);
    els.running = running;
    els.stop = stop;
    dialog.appendChild(running);

    var review = make('div', 'ob-executor-switch-review');
    review.hidden = true;
    var reviewCopy = make('p', '', t('上次执行结果尚未确认。请查看实际结果并记录处理情况；解除待核对后仍需单独点击切换。', 'The last turn has no confirmed outcome. Check what happened and record your review; switching still requires a separate click.'));
    var reason = make('p', 'ob-executor-switch-reason');
    var noteLabel = make('label', '', t('核对记录', 'Review note'));
    noteLabel.htmlFor = 'ob-executor-switch-note';
    var note = make('textarea', 'ob-executor-switch-note');
    note.id = 'ob-executor-switch-note';
    note.maxLength = 2000;
    note.rows = 3;
    note.placeholder = t('说明你检查到的实际结果。', 'Describe the actual outcome you checked.');
    note.dataset.executorSwitchNote = 'true';
    note.addEventListener('input', function () { renderStatus(); });
    var confirmRow = make('label', 'ob-executor-switch-confirm');
    var checkbox = root.document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.executorSwitchConfirm = 'true';
    checkbox.addEventListener('change', function () { renderStatus(); });
    var confirmText = make('span', '', t('我已检查这轮执行的实际结果。', 'I reviewed the actual outcome of this turn.'));
    confirmRow.appendChild(checkbox);
    confirmRow.appendChild(confirmText);
    var resolve = make('button', 'ob-executor-switch-resolve', t('记录核对结果', 'Record review'));
    resolve.type = 'button';
    resolve.dataset.executorSwitchResolve = 'true';
    resolve.addEventListener('click', resolveUnknown);
    review.appendChild(reviewCopy);
    review.appendChild(reason);
    review.appendChild(noteLabel);
    review.appendChild(note);
    review.appendChild(confirmRow);
    review.appendChild(resolve);
    els.review = review;
    els.reason = reason;
    els.note = note;
    els.confirm = checkbox;
    els.resolve = resolve;
    dialog.appendChild(review);

    var footer = make('div', 'ob-executor-switch-footer');
    var footerNote = make('span', 'ob-executor-switch-footer-note');
    var cancel = make('button', 'ob-executor-switch-cancel', t('取消', 'Cancel'));
    cancel.type = 'button';
    cancel.dataset.executorSwitchCancel = 'true';
    cancel.addEventListener('click', function () { closeDialog(true); });
    var submit = make('button', 'ob-executor-switch-submit', t('切换执行器', 'Switch executor'));
    submit.type = 'button';
    submit.dataset.executorSwitchSubmit = 'true';
    submit.addEventListener('click', switchExecutor);
    footer.appendChild(footerNote);
    footer.appendChild(cancel);
    footer.appendChild(submit);
    els.footerNote = footerNote;
    els.cancel = cancel;
    els.submit = submit;
    dialog.appendChild(footer);

    overlay.addEventListener('pointerdown', function (event) {
      if (event.target === overlay) closeDialog(true);
    });
    root.document.body.appendChild(overlay);
  }

  function listMatches() {
    var query = String(els.search.value || '').trim().toLocaleLowerCase();
    if (!query) return catalog.slice();
    return catalog.filter(function (row) {
      return [row.name, row.id, row.description, executorDescription(row)].join(' ').toLocaleLowerCase().indexOf(query) >= 0;
    });
  }

  function statusLabel(row) {
    if (row.id === defaultExecutorId) return t('默认', 'Default');
    if (row.kind === 'api') return t('API', 'API');
    return row.available === true ? t('已检测到程序', 'Program detected') : t('未检测到程序', 'Program not found');
  }

  function renderOptions() {
    if (!els.options) return;
    var rows = listMatches();
    var fragment = root.document.createDocumentFragment();
    rows.forEach(function (row, index) {
      var option = make('div', 'ob-executor-switch-option');
      option.id = 'ob-executor-option-' + index;
      option.dataset.executorId = row.id;
      option.setAttribute('role', 'option');
      var selected = row.id === selectedId;
      var available = row.available === true;
      var selectable = available && !actionBusy;
      option.setAttribute('aria-selected', selected ? 'true' : 'false');
      option.setAttribute('aria-disabled', selectable ? 'false' : 'true');
      if (selected) option.classList.add('is-selected');
      if (row.id === activeOptionId) option.classList.add('is-active');
      if (!available) option.classList.add('is-unavailable');
      if (available && actionBusy) option.classList.add('is-busy');
      option.appendChild(logoElement(row.id, 'ob-executor-switch-option-logo'));
      var copy = make('span', 'ob-executor-switch-option-copy');
      var name = make('span', 'ob-executor-switch-option-name', row.name || row.id);
      var descriptionText = executorDescription(row);
      var description = make('span', 'ob-executor-switch-option-description', descriptionText);
      copy.appendChild(name);
      if (descriptionText) copy.appendChild(description);
      option.appendChild(copy);
      var meta = make('span', 'ob-executor-switch-option-meta', statusLabel(row));
      option.appendChild(meta);
      var check = make('span', 'ob-executor-switch-option-check', '✓');
      check.setAttribute('aria-hidden', 'true');
      option.appendChild(check);
      fragment.appendChild(option);
    });
    els.options.replaceChildren(fragment);
    els.options.hidden = rows.length === 0 || catalog.length === 0;
    els.empty.hidden = rows.length !== 0 || catalog.length === 0 || loading;
    if (activeOptionId) {
      var active = Array.prototype.find.call(els.options.querySelectorAll('[data-executor-id]'), function (option) {
        return option.dataset.executorId === activeOptionId;
      });
      if (active) {
        els.search.setAttribute('aria-activedescendant', active.id);
        active.scrollIntoView({ block: 'nearest' });
      } else {
        activeOptionId = '';
        els.search.removeAttribute('aria-activedescendant');
      }
    } else {
      els.search.removeAttribute('aria-activedescendant');
    }
  }

  function selectedRow() {
    return catalog.find(function (row) { return row.id === selectedId; }) || null;
  }

  function transportKeys(row) {
    if (!row || row.kind !== 'native' || !row.transportCapabilities) return [];
    return Object.keys(row.transportCapabilities).filter(function (key) {
      return row.transportCapabilities[key] && row.transports && row.transports[key] === true;
    });
  }

  function transportLabel(value) {
    if (value === 'acp') return 'ACP';
    if (value === 'cli') return 'CLI';
    return value;
  }

  function modelKey(id, transport) { return id + '|' + (transport || ''); }

  function seedModel(row, transport) {
    if (!row) return '';
    var key = modelKey(row.id, transport);
    if (Object.prototype.hasOwnProperty.call(modelDrafts, key)) return modelDrafts[key];
    var binding = snapshot && snapshot.binding;
    if (binding && binding.executorId === row.id && (!transport || binding.transport === transport)) {
      return String(binding.model || '');
    }
    var currentRow = binding && catalog.find(function (candidate) { return candidate.id === binding.executorId; });
    var bot = activeBot();
    if (row.kind === 'api' && currentRow && currentRow.kind === 'api' && bot && bot.model) return String(bot.model);
    return '';
  }

  function setSelection(id) {
    var row = catalog.find(function (candidate) { return candidate.id === id; });
    if (!row || row.available !== true || actionBusy) return;
    var oldRow = selectedRow();
    var oldTransport = selectedTransport;
    if (oldRow && els.model && modelSupports(oldRow, oldTransport)) {
      modelDrafts[modelKey(oldRow.id, oldTransport)] = els.model.value;
    }
    selectedId = row.id;
    var keys = transportKeys(row);
    var binding = snapshot && snapshot.binding;
    selectedTransport = binding && binding.executorId === row.id && keys.indexOf(binding.transport) >= 0
      ? binding.transport : (keys.indexOf(row.transport) >= 0 ? row.transport : (keys[0] || ''));
    activeOptionId = row.id;
    render();
  }

  function setActiveOption(id) {
    var row = catalog.find(function (candidate) { return candidate.id === id; });
    if (!row || row.available !== true) return;
    activeOptionId = id;
    Array.prototype.forEach.call(els.options.querySelectorAll('[data-executor-id]'), function (option) {
      option.classList.toggle('is-active', option.dataset.executorId === id);
    });
    var target = Array.prototype.find.call(els.options.querySelectorAll('[data-executor-id]'), function (option) {
      return option.dataset.executorId === id;
    });
    if (target) {
      els.search.setAttribute('aria-activedescendant', target.id);
      target.scrollIntoView({ block: 'nearest' });
    }
  }

  function onOptionClick(event) {
    var option = event.target.closest('[data-executor-id]');
    if (option) setSelection(option.dataset.executorId);
  }

  function onOptionPointerOver(event) {
    var option = event.target.closest('[data-executor-id]');
    if (option && option.getAttribute('aria-disabled') !== 'true') setActiveOption(option.dataset.executorId);
  }

  function moveOption(direction, toEnd) {
    var rows = listMatches().filter(function (row) { return row.available === true; });
    if (!rows.length) { activeOptionId = ''; renderOptions(); return; }
    var index = rows.findIndex(function (row) { return row.id === activeOptionId; });
    if (toEnd === 'start') index = 0;
    else if (toEnd === 'end') index = rows.length - 1;
    else index = index < 0 ? (direction < 0 ? rows.length - 1 : 0) : (index + direction + rows.length) % rows.length;
    setActiveOption(rows[index].id);
  }

  function onSearchKeydown(event) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveOption(event.key === 'ArrowDown' ? 1 : -1);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      moveOption(0, event.key === 'Home' ? 'start' : 'end');
    } else if (event.key === 'Enter') {
      var row = catalog.find(function (candidate) { return candidate.id === activeOptionId; });
      if (!row && listMatches().filter(function (candidate) { return candidate.available === true; }).length === 1) {
        row = listMatches().filter(function (candidate) { return candidate.available === true; })[0];
      }
      if (row) { event.preventDefault(); setSelection(row.id); }
    }
  }

  function modelSupports(row, transport) {
    if (!row) return false;
    var caps = row.kind === 'native' && row.transportCapabilities && row.transportCapabilities[transport]
      ? row.transportCapabilities[transport] : row.capabilities;
    return !!(caps && caps.modelSelectionSupported === true);
  }

  function hasModelInput(row, transport) { return !!row && modelSupports(row, transport); }

  function currentStatus() {
    return snapshot && snapshot.state && snapshot.state.status || (loading ? 'loading' : 'unavailable');
  }

  function renderSettings() {
    var row = selectedRow();
    var transports = transportKeys(row);
    var showTransport = transports.length > 1;
    els.transportGroup.hidden = !showTransport;
    if (showTransport) {
      var key = row.id + '|' + transports.join(',') + '|' + selectedTransport;
      if (els.transport.dataset.renderKey !== key) {
        var options = root.document.createDocumentFragment();
        transports.forEach(function (transport) {
          var option = root.document.createElement('option');
          option.value = transport;
          option.textContent = transportLabel(transport);
          options.appendChild(option);
        });
        els.transport.replaceChildren(options);
        els.transport.value = selectedTransport;
        els.transport.dataset.renderKey = key;
      }
    }

    var showModel = hasModelInput(row, selectedTransport);
    els.modelGroup.hidden = !showModel;
    if (showModel) {
      var keyForModel = modelKey(row.id, selectedTransport);
      var modelValue = Object.prototype.hasOwnProperty.call(modelDrafts, keyForModel)
        ? modelDrafts[keyForModel] : seedModel(row, selectedTransport);
      if (els.model.dataset.renderKey !== keyForModel || els.model.value !== modelValue) {
        els.model.value = modelValue;
        els.model.dataset.renderKey = keyForModel;
      }
      var required = row.kind === 'api';
      els.model.required = required;
      els.model.placeholder = required
        ? t('输入当前 API 配置中的模型 ID', 'Enter a model ID from the current API configuration')
        : t('留空以使用此协议的默认模型', 'Leave empty to use this protocol’s default model');
      els.model.setAttribute('aria-required', required ? 'true' : 'false');
    } else {
      els.model.required = false;
      els.model.removeAttribute('aria-required');
    }
    els.settings.hidden = els.transportGroup.hidden && els.modelGroup.hidden;
  }

  function renderStatus() {
    var status = currentStatus();
    var busy = !!(snapshot && snapshot.busy);
    var binding = snapshot && snapshot.binding;
    var currentName = binding ? executorName(binding.executorId, activeBot()) : t('当前执行器', 'Current executor');
    var summary = '';
    if (loading && !snapshot) summary = t('正在读取执行器和本轮状态…', 'Loading executors and turn status…');
    else if (!snapshot) summary = t('当前执行器状态无法读取。重试后再继续。', 'The current executor state could not be read. Retry before continuing.');
    else if (status === 'running') summary = t('{name} 正在执行。', '{name} is running.', { name: currentName });
    else if (status === 'unknown') summary = t('{name} 上一轮的结果待核对。', 'The last turn on {name} needs review.', { name: currentName });
    else if (busy) summary = t('{name} 当前正忙，暂不能切换。', '{name} is busy and cannot be switched yet.', { name: currentName });
    else summary = t('当前：{name} · 空闲', 'Current: {name} · Idle', { name: currentName });
    if (actionNotice) summary += ' ' + actionNotice;
    els.status.textContent = summary;
    els.status.dataset.state = status;
    els.running.hidden = status !== 'running';
    els.review.hidden = status !== 'unknown';
    els.stop.disabled = actionBusy || !snapshot;
    els.resolve.disabled = actionBusy || !snapshot || busy || !snapshot.state || !snapshot.state.runId ||
      !els.confirm.checked || !els.note.value.trim();
    if (status === 'unknown' && snapshot && snapshot.state) {
      var runId = String(snapshot.state.runId || '');
      if (reviewRunId !== null && runId !== reviewRunId) {
        els.confirm.checked = false;
        els.note.value = '';
      }
      reviewRunId = runId;
      var reason = String(snapshot.state.reason || '');
      els.reason.textContent = reason ? t('待核对原因：{reason}', 'Review reason: {reason}', { reason: reason.slice(0, 240) }) : '';
      els.reason.hidden = !reason;
      els.note.disabled = actionBusy || busy || !runId;
      els.confirm.disabled = actionBusy || busy || !runId;
    }
  }

  function renderError() {
    var message = actionError || (loading && !catalog.length ? '' : '');
    els.error.hidden = !message;
    els.errorText.textContent = message;
    els.retry.hidden = loading;
  }

  function render() {
    if (!opened || !dialog) return;
    renderOptions();
    renderSettings();
    renderStatus();
    renderError();
    var row = selectedRow();
    var binding = snapshot && snapshot.binding;
    var status = currentStatus();
    var supports = row && modelSupports(row, selectedTransport);
    var modelValue = supports ? String(els.model.value || '').trim() : '';
    var requiresModel = row && row.kind === 'api' && supports;
    var noChange = binding && row && binding.executorId === row.id &&
      String(binding.transport || '') === String(row.kind === 'native' ? selectedTransport : '') &&
      (!supports || String(binding.model || '') === modelValue);
    var canSwitch = !!(row && row.available === true && snapshot && binding && !loading && !actionBusy &&
      status === 'idle' && snapshot.busy !== true && Number.isSafeInteger(binding.revision) &&
      (!requiresModel || modelValue.length > 0) && !noChange);
    els.submit.disabled = !canSwitch;
    els.submit.textContent = actionBusy ? t('正在保存…', 'Saving…') : t('切换执行器', 'Switch executor');
    els.cancel.disabled = false;
    els.footerNote.textContent = status === 'running'
      ? t('停止后仍需单独确认切换。', 'Stop first, then confirm the switch separately.')
      : status === 'unknown' ? t('先记录人工核对结果。', 'Record a human review before switching.')
        : (row && row.available !== true ? t('此程序尚未检测到。', 'This program was not detected.') : '');
    keepFocusInsideDialog();
  }

  function renderInitialSelection(preserveDraft) {
    var binding = snapshot && snapshot.binding;
    if (!binding) return;
    if (!preserveDraft || !selectedId) selectedId = binding.executorId;
    var row = catalog.find(function (candidate) { return candidate.id === selectedId; });
    var keys = transportKeys(row);
    if (!preserveDraft || keys.indexOf(selectedTransport) < 0) {
      selectedTransport = keys.indexOf(binding.transport) >= 0 && binding.executorId === selectedId
        ? binding.transport : (row && keys.indexOf(row.transport) >= 0 ? row.transport : (keys[0] || ''));
    }
  }

  function loadData(token, requestedBotId, preserveDraft) {
    loading = true;
    actionError = '';
    if (!preserveDraft) {
      catalog = [];
      defaultExecutorId = '';
      snapshot = null;
    }
    render();
    return Promise.all([
      callResult(bridge.listExecutors()),
      callResult(bridge.inspectExecutor(requestedBotId))
    ]).then(function (results) {
      if (!activeSession(token, requestedBotId)) return;
      var inventory = results[0];
      var inspection = results[1];
      catalog = Array.isArray(inventory.executors) ? inventory.executors.slice() : [];
      defaultExecutorId = inventory.defaultExecutorId || '';
      snapshot = inspection;
      renderInitialSelection(preserveDraft);
      var current = activeBot();
      if (current && executorIdForBot(current) === inspection.binding.executorId && !selectedId) selectedId = inspection.binding.executorId;
      loading = false;
      render();
      if (trigger) updateTrigger(current);
    }).catch(function (error) {
      if (!activeSession(token, requestedBotId)) return;
      loading = false;
      snapshot = null;
      actionError = String(error && error.message || error || t('读取失败，请重试。', 'Could not load the executor state. Retry.'));
      render();
    });
  }

  function retryLoad() {
    if (!opened || loading || actionBusy) return;
    var token = epoch;
    loadData(token, botId, true);
  }

  function open() {
    var bot = activeBot();
    if (!initialized || !bot || !bridge || opened) return;
    opened = true;
    botId = String(bot.id);
    epoch += 1;
    var token = epoch;
    catalog = [];
    defaultExecutorId = '';
    snapshot = null;
    selectedId = executorIdForBot(bot);
    selectedTransport = bot.agent && bot.agent.transport || '';
    modelDrafts = Object.create(null);
    activeOptionId = '';
    loading = true;
    actionBusy = false;
    actionError = '';
    actionNotice = '';
    reviewRunId = null;
    els.search.value = '';
    els.note.value = '';
    els.confirm.checked = false;
    overlay.hidden = false;
    if (trigger) trigger.setAttribute('aria-expanded', 'true');
    render();
    root.requestAnimationFrame(function () { if (opened && els.search) els.search.focus({ preventScroll: true }); });
    loadData(token, botId, false);
  }

  function closeDialog(restoreFocus) {
    if (!opened) return;
    opened = false;
    epoch += 1;
    loading = false;
    actionBusy = false;
    overlay.hidden = true;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) {
      root.requestAnimationFrame(function () {
        var currentTrigger = header && header.querySelector('[data-executor-switch-trigger]');
        if (currentTrigger && currentTrigger.isConnected) currentTrigger.focus({ preventScroll: true });
      });
    }
  }

  function apiFailureMessage(error) {
    return String(error && error.message || error || t('操作失败。所选内容已保留，请重试。', 'The action failed. Your selection is still here; try again.'));
  }

  function perform(method, request, successMessage, after) {
    if (!opened || actionBusy) return;
    var token = epoch;
    var requestedBotId = botId;
    actionBusy = true;
    actionError = '';
    actionNotice = '';
    render();
    callResult(bridge[method](request)).then(function (result) {
      if (!activeSession(token, requestedBotId)) return;
      snapshot = result;
      actionBusy = false;
      actionNotice = successMessage;
      if (after) after(result);
      var current = activeBot();
      if (trigger && current) updateTrigger(current);
      render();
    }).catch(function (error) {
      if (!activeSession(token, requestedBotId)) return;
      actionBusy = false;
      snapshot = null;
      actionError = apiFailureMessage(error);
      actionNotice = '';
      render();
    });
  }

  function stopTurn() {
    if (!snapshot || !snapshot.binding || currentStatus() !== 'running') return;
    actionNotice = '';
    perform('stopExecutor', botId, t('停止请求已返回；请按当前状态继续。', 'The stop request returned. Continue based on the current state.'));
  }

  function resolveUnknown() {
    if (!snapshot || !snapshot.binding || !snapshot.state || currentStatus() !== 'unknown') return;
    var note = String(els.note.value || '').trim();
    if (!els.confirm.checked || !note || !snapshot.state.runId) return;
    var request = {
      botId: botId,
      runId: snapshot.state.runId,
      expectedRevision: snapshot.binding.revision,
      confirmed: true,
      note: note
    };
    perform('resolveExecutor', request, t('核对记录已保存。请单独确认切换。', 'Review recorded. Confirm the switch separately.'), function () {
      els.note.value = '';
      els.confirm.checked = false;
    });
  }

  function switchExecutor() {
    var row = selectedRow();
    var binding = snapshot && snapshot.binding;
    if (!row || !binding || row.available !== true || currentStatus() !== 'idle' || snapshot.busy === true) return;
    var transport = row.kind === 'native' ? selectedTransport : '';
    var model = modelSupports(row, transport) ? String(els.model.value || '').trim() : '';
    if (row.kind === 'api' && !model) {
      actionError = t('请输入当前 API 配置使用的模型 ID。', 'Enter the model ID used by the current API configuration.');
      render();
      if (!els.modelGroup.hidden) els.model.focus({ preventScroll: true });
      return;
    }
    var requestId = root.crypto && typeof root.crypto.randomUUID === 'function'
      ? root.crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    var request = {
      botId: botId,
      executorId: row.id,
      expectedRevision: binding.revision,
      requestId: requestId
    };
    if (transport) request.transport = transport;
    if (model) request.model = model;
    perform('switchExecutor', request, t('执行器已切换。没有启动新一轮执行。', 'Executor switched. No new turn was started.'), function (result) {
      if (result.binding) {
        selectedId = result.binding.executorId;
        selectedTransport = result.binding.transport || '';
        modelDrafts[modelKey(selectedId, selectedTransport)] = String(result.binding.model || '');
        activeOptionId = selectedId;
      }
    });
  }

  function onTransportChange() {
    var row = selectedRow();
    if (!row) return;
    if (els.modelGroup && !els.modelGroup.hidden) modelDrafts[modelKey(row.id, selectedTransport)] = els.model.value;
    selectedTransport = els.transport.value;
    render();
  }

  function onModelInput() {
    var row = selectedRow();
    if (!row) return;
    modelDrafts[modelKey(row.id, selectedTransport)] = els.model.value;
    if (actionError) { actionError = ''; renderError(); }
    if (els.submit) els.submit.disabled = !canSwitchCurrent();
  }

  function canSwitchCurrent() {
    var row = selectedRow();
    var binding = snapshot && snapshot.binding;
    var status = currentStatus();
    var supports = row && modelSupports(row, selectedTransport);
    var model = supports ? String(els.model.value || '').trim() : '';
    var noChange = binding && row && binding.executorId === row.id &&
      String(binding.transport || '') === String(row.kind === 'native' ? selectedTransport : '') &&
      (!supports || String(binding.model || '') === model);
    return !!(row && row.available === true && binding && status === 'idle' && snapshot.busy !== true &&
      !loading && !actionBusy && Number.isSafeInteger(binding.revision) && !(row.kind === 'api' && supports && !model) && !noChange);
  }

  function onDialogKeydown(event) {
    if (!opened || !dialog) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDialog(true);
      return;
    }
    if (event.key !== 'Tab') return;
    var focusable = focusableInDialog();
    if (!focusable.length) { event.preventDefault(); return; }
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (!dialog.contains(root.document.activeElement)) { event.preventDefault(); first.focus({ preventScroll: true }); return; }
    if (event.shiftKey && root.document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && root.document.activeElement === last) { event.preventDefault(); first.focus(); }
  }

  function focusableInDialog() {
    if (!dialog) return [];
    return Array.prototype.slice.call(dialog.querySelectorAll('button:not(:disabled):not([hidden]), input:not(:disabled):not([hidden]), select:not(:disabled):not([hidden]), textarea:not(:disabled):not([hidden])'))
      .filter(function (node) { return node.getClientRects().length > 0; });
  }

  function keepFocusInsideDialog() {
    if (!opened || !dialog || dialog.contains(root.document.activeElement)) return;
    var focusable = focusableInDialog();
    var target = els.search && !els.search.disabled && els.search.getClientRects().length > 0
      ? els.search : focusable[0];
    if (target) target.focus({ preventScroll: true });
  }

  function onDocumentFocus(event) {
    if (opened && dialog && !dialog.contains(event.target)) keepFocusInsideDialog();
  }

  function onStateChanged() {
    if (!opened || loading || actionBusy) return;
    var token = epoch;
    var requestedBotId = botId;
    loadData(token, requestedBotId, true);
  }

  function sync() {
    if (!initialized) return;
    header = root.document.getElementById('bot-header');
    var bot = activeBot();
    var nextId = bot ? String(bot.id) : '';
    if (opened && (!bot || !callbacks.isChatView || callbacks.isChatView() !== true || botId !== nextId)) closeDialog(false);
    if (botId && botId !== nextId) {
      catalog = [];
      snapshot = null;
      selectedId = '';
      selectedTransport = '';
      modelDrafts = Object.create(null);
    }
    if (!bot || !header || !bridge || !callbacks.isChatView || callbacks.isChatView() !== true) {
      if (trigger && trigger.isConnected) trigger.remove();
      trigger = null;
      latestTriggerKey = '';
      return;
    }
    botId = nextId;
    mountTrigger(bot);
  }

  function init(options) {
    if (initialized) return;
    callbacks = options || {};
    bridge = callbacks.bridge || root.grokbot || null;
    if (!bridge || typeof bridge.listExecutors !== 'function') return;
    initialized = true;
    makeDialog();
    root.document.addEventListener('keydown', onDialogKeydown, true);
    root.document.addEventListener('focusin', onDocumentFocus, true);
    header = root.document.getElementById('bot-header');
    sync();
    if (header && root.MutationObserver) {
      observer = new root.MutationObserver(function () { sync(); });
      observer.observe(header, { childList: true });
    }
    if (!subscribed && typeof bridge.onStateChanged === 'function') {
      subscribed = true;
      bridge.onStateChanged(onStateChanged);
    }
  }

  root.OpenBotExecutorSwitch = {
    init: init,
    sync: sync,
    open: open,
    close: closeDialog
  };
})(window);
