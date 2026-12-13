(function (root) {
  'use strict';

  function tr(zh, en, params) {
    return root.OpenBotI18n ? root.OpenBotI18n.t(zh, en, params) : zh;
  }
  function byId(id) { return root.document.getElementById(id); }
  function isAppsVisible() {
    return !!(serviceSection && !serviceSection.hidden && panel && !panel.hidden &&
      settingsMask && !settingsMask.classList.contains('hidden'));
  }
  function element(tag, className, text) {
    var node = root.document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  var panel, settingsMask, serviceSection, statusMessage, serviceStateLabel, portInput, agUiEnabledInput, openAIChatEnabledInput, autoStartStatusEl, autoStartClearBtn, botSelect, publishButton;
  var codexBotSelect, codexBillingSelect, codexBackendSelect, codexModeSelect, codexTimeoutInput, codexConcurrentInput, publishCodexButton;
  var createCodexNameInput, createCodexModelInput, createCodexPersonaInput, createCodexBillingSelect, createCodexBackendSelect, createCodexModeSelect, createCodexTimeoutInput, createCodexConcurrentInput, createCodexButton, sandboxSummaryEl;
  var publicationsHost, emptyPublications, tokenDialog, tokenInput, tokenStatus, returnFocus;
  var returnFocusPublicationId = '', requestedBotId = '';
  var snapshot = null, loaded = false, pending = false, portDirty = false;
  var drafts = Object.create(null), confirmation = null, oneTimeBanner = null;
  var webPolicyDrafts = Object.create(null), agentPolicyDrafts = Object.create(null), sectionVersion = 0, undeliveredGrant = '';

  var unavailableReasons = {
    CLI_ACP_UNSUPPORTED: ['CLI/ACP 执行器通过本机 CLI 桥 (botstudio --workspace，兼容 openbot) 驱动，不走 HTTP BOT 服务。', 'CLI/ACP Bots use the local CLI bridge (botstudio --workspace, openbot compatible) rather than the HTTP BOT service.'],
    REMOTE_BOT_UNSUPPORTED: ['远程节点 BOT 通过节点通道转发，不走本机 HTTP BOT 服务。', 'Remote node Bots route through node channels rather than the local HTTP BOT service.'],
    MODEL_UNCONFIGURED: ['BOT 尚未配置可用模型。', 'Configure an available model for this BOT first.'],
    HARNESS_UNSUPPORTED: ['当前执行器尚不支持 BOT 服务发布。', 'This execution harness is not supported by the BOT service.'],
    EXECUTOR_BINDING_CHANGED: ['BOT 执行器绑定已变化，请重新保存模型设置。', 'The BOT executor binding changed. Save its model settings again.']
  };

  var errorTranslations = {
    INVALID_ARGUMENT: ['输入无效，请检查名称、端口、权限和配额。', 'The settings are invalid. Check the name, port, permissions, and quota.'],
    PRIVATE_STATE_REQUIRED: ['服务目录权限不安全；服务未开放。请检查私有目录后重试。', 'The service directory permissions are unsafe. No service was opened. Check the private directory and try again.'],
    STATE_UNAVAILABLE: ['服务配置无法安全读取；服务未开放。请恢复私有配置后重试。', 'The service configuration could not be read safely. No service was opened. Restore the private configuration and try again.'],
    STATE_WRITE_FAILED: ['服务配置保存失败，请检查目录后重试。', 'The service configuration could not be saved. Check the directory and try again.'],
    SERVICE_CLOSED: ['服务管理器已关闭，请重新打开 Bot Studio。', 'The service manager has closed. Reopen Bot Studio and try again.'],
    STOP_REQUIRED: ['请先停止服务，再修改监听端口。', 'Stop the service before changing its port.'],
    SERVICE_RELOAD_FAILED: ['服务配置更新失败，入口已停止。请刷新状态后重试。', 'The service configuration update failed and the listener stopped. Refresh the status and try again.'],
    EADDRINUSE: ['监听端口已被占用，请修改端口后重试。', 'The port is already in use. Choose another port and try again.'],
    SERVICE_START_FAILED: ['服务启动失败，请检查 BOT 配置和私有服务目录后重试。', 'The service could not start. Check the BOT configuration and private service directory, then try again.'],
    PUBLICATION_REQUIRED: ['请先选择并发布一个可用的本机 API BOT。', 'Publish an available local API BOT first.'],
    BOT_NOT_FOUND: ['该 BOT 不存在或已不可用，请刷新列表。', 'This BOT no longer exists or is unavailable. Refresh the list.'],
    CLI_ACP_UNSUPPORTED: ['CLI/ACP 执行器通过本机 CLI 桥 (botstudio --workspace，兼容 openbot) 驱动，不走 HTTP BOT 服务。', 'CLI/ACP Bots use the local CLI bridge (botstudio --workspace, openbot compatible) rather than the HTTP BOT service.'],
    REMOTE_BOT_UNSUPPORTED: ['远程节点 BOT 通过节点通道转发，不走本机 HTTP BOT 服务。', 'Remote node Bots route through node channels rather than the local HTTP BOT service.'],
    HARNESS_UNSUPPORTED: ['当前执行器尚不支持 BOT 服务发布。', 'This execution harness is not supported by the BOT service.'],
    MODEL_UNCONFIGURED: ['BOT 尚未配置可用模型。', 'Configure an available model for this BOT first.'],
    EXECUTOR_BINDING_CHANGED: ['BOT 执行器绑定已变化，请重新保存模型设置。', 'The BOT executor binding changed. Save its model settings again.'],
    AUTO_START_SCOPE_DENIED: ['当前已绑定单发布自动启动偏好；请先点击「清除自动启动偏好」后再修改端口、开关或发布另一个 BOT。', 'Clear the single-publication auto-start preference before changing port/toggles or publishing another BOT.'],
    PUBLICATION_POLICY_CHANGED: ['网页工具策略版本已变化，请刷新状态后重试。', 'The web tools policy changed. Refresh the status and try again.'],
    PUBLICATION_EXECUTOR_UNSUPPORTED: ['当前 BOT 执行器不支持模型内网页工具，可仅启用直调网页工具。', 'This BOT executor does not support model web tools; you can enable direct web tools instead.'],
    PUBLISHED_WEB_NOT_CONFIGURED: ['请填写已配置有效 DeepSeek API Key 的模型连接 ID（如 deepseek）。', 'Enter a configured DeepSeek profile ID with a valid API key (e.g. deepseek).'],
    PUBLICATION_NOT_FOUND: ['服务发布记录不存在，请刷新列表。', 'The publication no longer exists. Refresh the list.'],
    GRANT_NOT_FOUND: ['调用者不存在或已撤销，请刷新列表。', 'The caller no longer exists or has already been revoked. Refresh the list.'],
    CONSTRAINED_BILLING_KEY_REQUIRED: ['必须选择已配置 API Key 与 Base URL 的计费配置，才可发布或运行约束共享版 Codex。', 'Select a billing API profile with an API key and Base URL before sharing Codex.'],
    CONSTRAINED_SANDBOX_UNAVAILABLE: ['所选隔离沙箱当前不可用；已拒绝降级裸跑 Codex。', 'The selected sandbox backend is unavailable; unisolated fallback was refused.'],
    CONSTRAINED_SANDBOX_REQUIRED: ['必须启用有效的内核或容器隔离沙箱后方可共享 Codex BOT。', 'An active kernel or container sandbox is required to share Codex BOT.'],
    CONSTRAINED_CODEX_ONLY: ['约束共享模式仅适用于本机 Codex 智能体 BOT。', 'Constrained share mode is only available for local Codex agent BOTs.'],
    CONSTRAINED_CODEX_UNAVAILABLE: ['当前主机未检测到可用的 Codex CLI 执行程序。', 'No usable Codex CLI executable was detected on this host.'],
    CONSTRAINED_WEB_TOOLS_FORBIDDEN: ['约束共享版 Codex BOT 已禁用网页工具授权。', 'Web tools are disabled for constrained shared Codex BOTs.'],
    INVALID_AGENT_POLICY: ['约束共享策略参数无效，请检查沙箱、超时和并发上限设置。', 'The constrained sharing policy parameters are invalid.'],
    PUBLICATION_MODE_CONFLICT: ['该 BOT 已按另一种共享模式发布，请先移除原发布再切换。', 'This BOT is already published under another share mode. Remove the existing publication first.']
  };

  function isEnglish() {
    return root.OpenBotI18n && root.OpenBotI18n.locale === 'en';
  }
  function reasonText(code) {
    var entry = unavailableReasons[String(code || '')];
    return entry ? tr(entry[0], entry[1]) : (code ? tr('暂不可发布（{code}）', 'Unavailable ({code})', { code: String(code) }) : tr('暂不可发布', 'Unavailable'));
  }
  function formatError(error) {
    var code = error && String(error.code || '');
    var message = error && String(error.message || '');
    if (code === 'BOT_SERVICE_BRIDGE_UNAVAILABLE') {
      return tr('暂时无法读取 BOT 服务状态。请在 Bot Studio 桌面版中刷新。', 'BOT service status is unavailable. Refresh it in the Bot Studio desktop app.');
    }
    if (code && errorTranslations[code]) {
      var pair = errorTranslations[code];
      return (isEnglish() ? pair[1] : (message || pair[0])) + ' [' + code + ']';
    }
    if (code) {
      return (isEnglish() ? 'The request failed. Refresh the service status and try again.' : (message || '操作失败，请刷新状态后重试。')) + ' [' + code + ']';
    }
    return message || tr('操作失败，请刷新状态后重试。', 'The request failed. Refresh the service status and try again.');
  }
  function formatStatusError(value) {
    var message = String(value || '');
    if (!isEnglish()) return message;
    if (message.indexOf('配置无法安全读取') >= 0) return 'The service configuration could not be read safely. No listener was opened. Restore the private configuration and restart Bot Studio.';
    if (message.indexOf('配置更新未成功') >= 0) return 'The service configuration update failed and the listener stopped. Try starting it again.';
    if (message.indexOf('回滚未完成') >= 0) return 'Credential rollback did not finish and the service stopped. Restore the private configuration before restarting.';
    return 'The service reported an error. Refresh the status and try again.';
  }
  function showMessage(message, state) {
    if (!statusMessage) return;
    statusMessage.textContent = message || '';
    statusMessage.dataset.state = state || 'idle';
  }
  function failFromResult(result) {
    var error = new Error(result && result.message ? String(result.message) : 'Request failed');
    if (result && result.code) error.code = String(result.code);
    throw error;
  }
  function statusShape(value) {
    return !!(value && value.ok === true && typeof value.running === 'boolean');
  }
  function readBridgeMethod(name) {
    var bridge = root.grokbot;
    if (!bridge || typeof bridge[name] !== 'function') {
      var error = new Error('BOT service bridge is unavailable');
      error.code = 'BOT_SERVICE_BRIDGE_UNAVAILABLE';
      throw error;
    }
    return bridge[name].bind(bridge);
  }
  function takeSnapshot(value) {
    if (!statusShape(value)) failFromResult(value || { code: 'BOT_SERVICE_STATUS_INVALID', message: '服务状态格式无效。' });
    snapshot = value;
    renderCallingModes(value);
    loaded = true;
    render();
  }
  function formatNumber(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return root.OpenBotI18n ? root.OpenBotI18n.number(value) : String(value);
  }
  function formatTime(value) {
    if (!value) return '—';
    var date = new Date(value);
    if (!Number.isFinite(date.getTime())) return String(value);
    try {
      return date.toLocaleString(root.OpenBotI18n ? root.OpenBotI18n.locale : 'zh-CN', {
        year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
      });
    } catch (_) { return date.toISOString(); }
  }
  function setDisabledState(button, disabled) {
    if (!button) return;
    button.setAttribute('data-disabled-state', disabled ? 'true' : 'false');
  }
  function syncActions() {
    root.document.querySelectorAll('#bot-service-settings [data-bot-service-action]').forEach(function (button) {
      button.disabled = pending || button.getAttribute('data-disabled-state') === 'true';
    });
    if (botSelect) botSelect.disabled = pending || !loaded;
    var codexSection = byId('bot-service-codex-share');
    if (codexSection) {
      codexSection.querySelectorAll('input, select, textarea').forEach(function (control) {
        control.disabled = pending || !loaded;
      });
    }
    if (publicationsHost) {
      publicationsHost.querySelectorAll('.bot-service-grant-form input, .bot-service-grant-form select, .bot-service-web-policy-form input, .bot-service-web-policy-form button').forEach(function (control) {
        var publication = snapshot && snapshot.publications && snapshot.publications.find(function (item) {
          return item.id === control.form.getAttribute('data-publication-id');
        });
        control.disabled = pending || !loaded || !publication || !publication.available;
      });
      publicationsHost.querySelectorAll('.bot-service-agent-policy-form input, .bot-service-agent-policy-form select, .bot-service-agent-policy-form button').forEach(function (control) {
        var publication = snapshot && snapshot.publications && snapshot.publications.find(function (item) {
          return item.id === control.form.getAttribute('data-publication-id');
        });
        var botRow = publication && snapshot && Array.isArray(snapshot.bots) && snapshot.bots.find(function (item) {
          return item.id === publication.botId;
        });
        control.disabled = pending || !loaded || !publication || !botRow || botRow.constrainedShareSupported === false;
      });
    }
  }
  function renderServiceState() {
    if (!serviceStateLabel) return;
    if (!loaded || !snapshot) {
      serviceStateLabel.textContent = tr('尚未读取', 'Not checked');
      serviceStateLabel.dataset.state = 'idle';
      return;
    }
    var running = !!snapshot.running;
    serviceStateLabel.textContent = running
      ? tr('运行中 · 端口 {port}', 'Running · port {port}', { port: snapshot.port })
      : tr('已停止 · 端口 {port}', 'Stopped · port {port}', { port: snapshot.port });
    serviceStateLabel.dataset.state = running ? 'ready' : 'idle';
  }
  function renderMetrics() {
    var metrics = snapshot && snapshot.metrics || {};
    byId('bot-service-requests').textContent = formatNumber(metrics.requests);
    byId('bot-service-failures').textContent = formatNumber(metrics.failures);
    byId('bot-service-in-flight').textContent = formatNumber(metrics.inFlight);
    byId('bot-service-last-access').textContent = formatTime(metrics.lastAccessAt);
    var url = snapshot && typeof snapshot.url === 'string' ? snapshot.url : '';
    var baseUrlEl = byId('bot-service-base-url');
    if (baseUrlEl) {
      baseUrlEl.textContent = url;
      baseUrlEl.dataset.empty = url ? 'false' : 'true';
      baseUrlEl.setAttribute('data-placeholder', tr('未启动 · 启动服务后显示本地地址', 'Not running · Start service to generate URL'));
    }
    setDisabledState(byId('bot-service-copy-base'), !url);
  }
  function syncPort() {
    var running = !!(snapshot && snapshot.running);
    if (loaded && snapshot && !portDirty) portInput.value = String(snapshot.port || 4818);
    portInput.disabled = pending || running;
    var port = Number(portInput.value);
    var valid = Number.isInteger(port) && port >= 1024 && port <= 65535 && portInput.checkValidity();
    var hasPublication = !!(snapshot && Array.isArray(snapshot.publications) && snapshot.publications.length);
    // Start uses the saved port. Never let a different draft appear to have started.
    setDisabledState(byId('bot-service-configure'), !loaded || running || !portDirty || !valid);
    setDisabledState(byId('bot-service-start'), !loaded || running || !hasPublication || portDirty || !valid);
    setFieldError(portInput, null, valid);
    var note = byId('bot-service-port-note');
    if (note) {
      var hint = running || !loaded
        ? tr('停止服务后可修改端口。', 'Stop the service to edit the port.')
        : !valid ? tr('请输入 1024–65535 之间的整数。', 'Enter a whole number from 1024 to 65535.')
        : portDirty ? tr('启动前请先保存端口。', 'Save the port before starting.')
        : !hasPublication ? tr('先在下方发布一个 Bot，即可启动服务。', 'Publish a Bot below to start the service.')
        : tr('服务将在此端口启动。', 'The service will start on this port.');
      if (note.textContent !== hint) note.textContent = hint;
    }
  }
  function renderAgUiSetting() {
    if (!agUiEnabledInput) return;
    agUiEnabledInput.checked = !!(loaded && snapshot && snapshot.agUiEnabled === true);
    setDisabledState(agUiEnabledInput, !loaded || !snapshot || !!snapshot.running);
  }
  function renderOpenAIChatSetting() {
    if (!openAIChatEnabledInput) return;
    openAIChatEnabledInput.checked = !!(loaded && snapshot && snapshot.openAIChatEnabled === true);
    setDisabledState(openAIChatEnabledInput, !loaded || !snapshot || !!snapshot.running);
  }
  function findPublication(id) {
    return (snapshot && Array.isArray(snapshot.publications) ? snapshot.publications : []).find(function (publication) { return publication.id === id; });
  }
  function renderAutoStartSetting() {
    if (!autoStartStatusEl || !autoStartClearBtn) return;
    var autoStart = loaded && snapshot && snapshot.autoStart && typeof snapshot.autoStart === 'object' ? snapshot.autoStart : null;
    var pubId = autoStart && typeof autoStart.publicationId === 'string' ? autoStart.publicationId : '';
    var errText = autoStart && typeof autoStart.error === 'string' ? autoStart.error : '';
    if (pubId) {
      var pub = findPublication(pubId);
      var label = pub && pub.name ? String(pub.name) : pubId;
      autoStartStatusEl.textContent = tr('自动启动：已绑定 {name}', 'Auto-start: Bound to {name}', { name: label }) + (errText ? ' · ' + errText : '');
      autoStartClearBtn.hidden = false;
      setDisabledState(autoStartClearBtn, !loaded);
    } else if (errText) {
      autoStartStatusEl.textContent = tr('自动启动：{error}', 'Auto-start: {error}', { error: errText });
      autoStartClearBtn.hidden = false;
      setDisabledState(autoStartClearBtn, !loaded);
    } else {
      autoStartStatusEl.textContent = tr('自动启动：未设置（可在下方单发布卡片中开启）', 'Auto-start: Not set (can be enabled on a single publication below)');
      autoStartClearBtn.hidden = true;
      setDisabledState(autoStartClearBtn, true);
    }
  }
  function findBot(id) {
    return (snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : []).find(function (bot) { return bot.id === id; });
  }
  function publishedBotIds() {
    return new Set((snapshot && Array.isArray(snapshot.publications) ? snapshot.publications : []).map(function (publication) { return publication.botId; }));
  }
  function renderBots() {
    var selected = botSelect.value;
    var published = publishedBotIds();
    var placeholder = element('option', '', tr('选择 BOT…', 'Select a BOT…'));
    placeholder.value = '';
    botSelect.replaceChildren(placeholder);
    var bots = snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : [];
    bots.forEach(function (bot) {
      var id = String(bot.id || '');
      var name = String(bot.name || id || tr('未命名 BOT', 'Unnamed BOT'));
      var unavailable = !bot.available;
      var alreadyPublished = published.has(id);
      var option = element('option');
      option.value = id;
      option.textContent = name + (alreadyPublished ? ' — ' + tr('已发布', 'Already published') : unavailable ? ' — ' + reasonText(bot.reason) : '');
      option.disabled = unavailable || alreadyPublished;
      if (unavailable && bot.reason) option.title = reasonText(bot.reason);
      botSelect.appendChild(option);
    });
    if (selected && Array.from(botSelect.options).some(function (option) { return option.value === selected && !option.disabled; })) botSelect.value = selected;
    else botSelect.value = '';
    const chosen = bots.find(bot => bot.id === botSelect.value);
    byId('bot-service-selected-avatar')?.remove();
    const face = chosen && visibleBotIdentity(chosen, false);
    if (face) { face.id = 'bot-service-selected-avatar'; botSelect.before(face); }
    if (!bots.length && loaded) {
      byId('bot-service-bot-note').textContent = tr('没有可发布的 BOT。先创建 BOT 并配置可用的本机 API 模型。', 'No Bots are available. Create a BOT and configure a local API model first.');
    } else {
      byId('bot-service-bot-note').textContent = tr('CLI/ACP、远程 BOT 和未配置模型的 BOT 不可发布。每个 BOT 只创建一条固定发布。', 'CLI/ACP Bots, remote Bots, and Bots without a configured model are unavailable. Each BOT has one publication.');
    }
    setDisabledState(publishButton, !loaded || !botSelect.value || !findBot(botSelect.value) || !findBot(botSelect.value).available);
    renderConstrainedShareControls();
  }
  function backendAvailable(backends, id) {
    if (!backends || id === 'auto') {
      return !!(backends && ((backends.seatbelt && backends.seatbelt.available) ||
        (backends.docker && backends.docker.available) ||
        (backends['apple-container'] && backends['apple-container'].available)));
    }
    return !!(backends[id] && backends[id].available);
  }
  function populateBillingSelect(select, profiles, fallbackValue) {
    if (!select) return;
    var previous = select.value || fallbackValue || '';
    var placeholder = element('option', '', profiles.length
      ? tr('选择计费 API 配置…', 'Select billing profile…')
      : tr('暂无 API 配置（请先在模型设置中添加）', 'No API profiles configured'));
    placeholder.value = '';
    select.replaceChildren(placeholder);
    var firstReady = '';
    profiles.forEach(function (profile) {
      var id = String(profile.id || '');
      var opt = element('option');
      opt.value = id;
      var suffix = !profile.ready
        ? ' — ' + tr('缺少 API Key 或 Base URL', 'Missing API key or Base URL')
        : (profile.model ? ' · ' + String(profile.model) : '');
      opt.textContent = String(profile.name || id) + suffix;
      opt.disabled = !profile.ready;
      if (profile.ready && !firstReady) firstReady = id;
      select.appendChild(opt);
    });
    if (previous && Array.from(select.options).some(function (o) { return o.value === previous && !o.disabled; })) {
      select.value = previous;
    } else if (!fallbackValue && firstReady) {
      select.value = firstReady;
    } else {
      select.value = '';
    }
  }
  function populateBackendSelect(select, backends, selectedValue) {
    if (!select) return;
    var current = selectedValue || select.value || 'auto';
    var items = [
      ['auto', tr('自动优先容器 / 内核沙箱', 'Auto (Container / Seatbelt)')],
      ['seatbelt', 'macOS Seatbelt (sandbox-exec)'],
      ['docker', 'Docker Container'],
      ['apple-container', 'Apple Container']
    ];
    select.replaceChildren();
    items.forEach(function (pair) {
      var id = pair[0];
      var opt = element('option');
      opt.value = id;
      var info = backends && backends[id];
      var ok = id === 'auto' ? backendAvailable(backends, 'auto') : Boolean(info && info.available);
      opt.textContent = pair[1] + (ok ? '' : ' (' + tr('不可用', 'Unavailable') + ')');
      if (id !== 'auto' && info && info.reason) opt.title = String(info.reason);
      select.appendChild(opt);
    });
    select.value = items.some(function (p) { return p[0] === current; }) ? current : 'auto';
  }
  function renderConstrainedShareControls() {
    var backends = (snapshot && snapshot.sandboxBackends) || null;
    var profiles = snapshot && Array.isArray(snapshot.billingProfiles) ? snapshot.billingProfiles : [];
    var bots = snapshot && Array.isArray(snapshot.bots) ? snapshot.bots : [];
    var published = publishedBotIds();

    if (sandboxSummaryEl) {
      if (!loaded) {
        sandboxSummaryEl.textContent = tr('等待服务状态加载…', 'Waiting for service status…');
      } else {
        var readyNames = ['apple-container', 'docker', 'seatbelt']
          .filter(function (id) { return backends && backends[id] && backends[id].available; })
          .map(function (id) { return (backends[id] && backends[id].label) || id; });
        var readyProfilesCount = profiles.filter(function (p) { return p.ready; }).length;
        sandboxSummaryEl.textContent = (readyNames.length
          ? tr('已就绪沙箱：{names}', 'Available sandboxes: {names}', { names: readyNames.join(' · ') })
          : tr('当前主机未检测到可用内核或容器沙箱（已阻止裸跑）', 'No isolation sandbox available on this host')) +
          ' · ' + tr('可用计费配置 {count} 个', '{count} billing profile(s) ready', { count: formatNumber(readyProfilesCount) });
      }
    }

    if (codexBotSelect) {
      var prevCodex = codexBotSelect.value;
      var placeholder = element('option', '', tr('选择 Codex BOT…', 'Select a Codex BOT…'));
      placeholder.value = '';
      codexBotSelect.replaceChildren(placeholder);
      bots.filter(function (bot) { return bot.constrainedShareSupported; }).forEach(function (bot) {
        var id = String(bot.id || '');
        var opt = element('option');
        opt.value = id;
        var already = published.has(id);
        opt.textContent = String(bot.name || id) + (already ? ' — ' + tr('已发布', 'Already published') : '');
        opt.disabled = already;
        codexBotSelect.appendChild(opt);
      });
      if (prevCodex && Array.from(codexBotSelect.options).some(function (o) { return o.value === prevCodex && !o.disabled; })) {
        codexBotSelect.value = prevCodex;
      } else {
        codexBotSelect.value = '';
      }
    }

    populateBillingSelect(codexBillingSelect, profiles, '');
    populateBillingSelect(createCodexBillingSelect, profiles, '');
    populateBackendSelect(codexBackendSelect, backends, codexBackendSelect && codexBackendSelect.value);
    populateBackendSelect(createCodexBackendSelect, backends, createCodexBackendSelect && createCodexBackendSelect.value);

    if (publishCodexButton) {
      var canPublishCodex = !!(loaded && codexBotSelect && codexBotSelect.value &&
        codexBillingSelect && codexBillingSelect.value &&
        backendAvailable(backends, codexBackendSelect ? codexBackendSelect.value : 'auto'));
      setDisabledState(publishCodexButton, !canPublishCodex);
    }
    if (createCodexButton) {
      var canCreateCodex = !!(loaded && createCodexBillingSelect && createCodexBillingSelect.value &&
        backendAvailable(backends, createCodexBackendSelect ? createCodexBackendSelect.value : 'auto'));
      setDisabledState(createCodexButton, !canCreateCodex);
    }
  }
  function translatedTaskStatus(value) {
    var status = String(value || '');
    var key = status.toLowerCase();
    var known = {
      queued: ['排队中', 'Queued'], waiting: ['等待中', 'Waiting'], pending: ['等待中', 'Pending'],
      running: ['运行中', 'Running'], in_progress: ['运行中', 'In progress'], 'in-progress': ['运行中', 'In progress'],
      completed: ['已完成', 'Completed'], done: ['已完成', 'Done'], succeeded: ['已完成', 'Completed'], success: ['已完成', 'Completed'],
      failed: ['失败', 'Failed'], error: ['失败', 'Failed'], interrupted: ['已中断', 'Interrupted'], cancelled: ['已取消', 'Cancelled'], canceled: ['已取消', 'Cancelled'],
      needs_approval: ['等待批准', 'Needs approval'], awaiting_approval: ['等待批准', 'Awaiting approval']
    };
    return known[key] ? tr(known[key][0], known[key][1]) : status || '—';
  }
  function translatedScope(scope) {
    var value = String(scope || '');
    var key = value.toLowerCase();
    if (key === 'bot:read' || key === 'read' || key === 'read_only') return tr('只读', 'Read only');
    if (key === 'bot:invoke' || key === 'invoke' || key === 'call') return tr('调用 BOT', 'Invoke BOT');
    if (key === 'bot:cancel' || key === 'cancel') return tr('取消调用', 'Cancel calls');
    if (key === 'tool:web_search') return tr('网页搜索', 'Web search');
    if (key === 'tool:web_read') return tr('网页读取', 'Web read');
    return value;
  }
  function directToolScopes(publication) {
    var tools = publication?.webPolicy?.directTools;
    return Array.isArray(tools) ? tools : [];
  }
  function callerPermissions(grant) {
    var scopes = Array.isArray(grant.scopes) ? grant.scopes : [];
    return scopes.length ? scopes.map(translatedScope).join(' · ') : '—';
  }
  function formatExpiry(expiresAt) {
    if (!expiresAt) return tr('永不过期', 'Never expires');
    var ts = Number(expiresAt);
    if (!Number.isFinite(ts)) return '—';
    var dateText = formatTime(ts);
    var diffDays = Math.ceil((ts - Date.now()) / 86400000);
    if (diffDays <= 0) return tr('已过期 ({date})', 'Expired ({date})', { date: dateText });
    return tr('{days} 天后到期 ({date})', 'Expires in {days}d ({date})', { days: formatNumber(diffDays), date: dateText });
  }
  function setFieldError(input, errorEl, valid, message) {
    if (!input) return;
    input.setAttribute('aria-invalid', valid ? 'false' : 'true');
    input.classList.toggle('user-invalid-fallback', !valid);
    if (errorEl) {
      if (valid) {
        errorEl.textContent = '';
        errorEl.hidden = true;
        if (input.getAttribute('aria-describedby') === errorEl.id) input.removeAttribute('aria-describedby');
      } else {
        errorEl.textContent = message || '';
        errorEl.hidden = false;
        if (errorEl.id) input.setAttribute('aria-describedby', errorEl.id);
      }
    }
  }
  function ensureDraft(publicationId) {
    if (!drafts[publicationId]) drafts[publicationId] = { name: '', readOnly: true, requestsPerMinute: '60', expiresInDays: '', dailyRequestLimit: '', directWebSearch: false, directWebRead: false };
    return drafts[publicationId];
  }
  function saveDraft(form) {
    if (!form) return;
    var publicationId = form.getAttribute('data-publication-id');
    if (!publicationId) return;
    var draft = ensureDraft(publicationId);
    var name = form.elements.namedItem('name');
    var readOnly = form.elements.namedItem('readOnly');
    var rate = form.elements.namedItem('requestsPerMinute');
    var expiry = form.elements.namedItem('expiresInDays');
    var dailyLimit = form.elements.namedItem('dailyRequestLimit');
    var dSearch = form.elements.namedItem('directWebSearch');
    var dRead = form.elements.namedItem('directWebRead');
    if (name) draft.name = name.value;
    if (readOnly) draft.readOnly = readOnly.checked;
    if (rate) draft.requestsPerMinute = rate.value;
    if (expiry) draft.expiresInDays = expiry.value;
    if (dailyLimit) draft.dailyRequestLimit = dailyLimit.value;
    if (dSearch) draft.directWebSearch = dSearch.checked;
    if (dRead) draft.directWebRead = dRead.checked;
  }
  function saveAllDrafts() {
    if (!publicationsHost) return;
    publicationsHost.querySelectorAll('.bot-service-grant-form').forEach(saveDraft);
  }
  function resetDraft(publicationId) {
    drafts[publicationId] = { name: '', readOnly: true, requestsPerMinute: '60', expiresInDays: '', dailyRequestLimit: '', directWebSearch: false, directWebRead: false };
    var form = Array.from(publicationsHost.querySelectorAll('.bot-service-grant-form')).find(function (item) {
      return item.getAttribute('data-publication-id') === publicationId;
    });
    if (!form) return;
    var name = form.elements.namedItem('name');
    var readOnly = form.elements.namedItem('readOnly');
    var rate = form.elements.namedItem('requestsPerMinute');
    var expiry = form.elements.namedItem('expiresInDays');
    var dailyLimit = form.elements.namedItem('dailyRequestLimit');
    var dSearch = form.elements.namedItem('directWebSearch');
    var dRead = form.elements.namedItem('directWebRead');
    if (name) { name.value = ''; name.setAttribute('aria-invalid', 'false'); name.classList.remove('user-invalid-fallback'); }
    if (readOnly) readOnly.checked = true;
    if (rate) { rate.value = '60'; rate.setAttribute('aria-invalid', 'false'); rate.classList.remove('user-invalid-fallback'); }
    if (expiry) expiry.value = '';
    if (dailyLimit) dailyLimit.value = '';
    if (dSearch) dSearch.checked = false;
    if (dRead) dRead.checked = false;
  }
  function createActionButton(label, action, publicationId, disabled) {
    var button = element('button', 'btn', label);
    button.type = 'button';
    button.setAttribute('data-bot-service-action', '');
    button.setAttribute('data-action', action);
    button.setAttribute('data-publication-id', publicationId);
    setDisabledState(button, !!disabled);
    return button;
  }
  function makeAddress(label, url, kind, publicationId) {
    var row = element('div', 'bot-service-address');
    row.setAttribute('data-endpoint', kind);
    row.setAttribute('data-publication-id', publicationId);
    row.appendChild(element('span', '', label));
    var code = element('code', '', url || '—');
    code.setAttribute('data-endpoint-value', kind);
    row.appendChild(code);
    var copy = createActionButton(tr('复制', 'Copy'), 'copy-' + kind, publicationId, !url);
    copy.addEventListener('click', function () { copyText(url, tr('地址已复制。', 'Address copied.')); });
    row.appendChild(copy);
    return row;
  }
  function renderRecent(publication, container) {
    var recent = Array.isArray(publication.recent) ? publication.recent.slice(0, 5) : [];
    if (!recent.length) return;
    var heading = element('div', 'bot-service-callers-heading');
    var title = element('h5', '', tr('最近请求', 'Recent requests'));
    heading.appendChild(title);
    container.appendChild(heading);
    var list = element('ul', 'bot-service-caller-list bot-service-recent-list');
    recent.forEach(function (task) {
      var item = element('li', 'bot-service-caller');
      var main = element('span', 'bot-service-caller-main');
      main.appendChild(element('span', 'bot-service-caller-name', String(task.id || '—')));
      main.appendChild(element('span', 'bot-service-caller-meta', translatedTaskStatus(task.status) + ' · ' + formatTime(task.updatedAt || task.createdAt)));
      item.appendChild(main);
      list.appendChild(item);
    });
    container.appendChild(list);
  }
  function renderGrant(publication, grant, list) {
    var item = element('li', 'bot-service-caller');
    item.setAttribute('data-publication-id', String(publication.id || ''));
    item.setAttribute('data-grant-id', String(grant.id || ''));
    var main = element('span', 'bot-service-caller-main');
    var titleRow = element('span', 'bot-service-caller-title');
    titleRow.appendChild(element('span', 'bot-service-caller-name', String(grant.name || grant.id || '—')));
    titleRow.appendChild(element('code', 'bot-service-key-suffix', grant.keySuffix ? '••••' + String(grant.keySuffix) : '—'));
    main.appendChild(titleRow);
    var todayCount = Number.isInteger(grant.todayRequests) ? grant.todayRequests : 0;
    var dailyText = Number.isInteger(grant.dailyRequestLimit)
      ? tr('今日 {used} / {limit} 次', 'Today {used} / {limit}', { used: formatNumber(todayCount), limit: formatNumber(grant.dailyRequestLimit) })
      : tr('今日 {used} 次 · 日配额不限', 'Today {used} · No daily cap', { used: formatNumber(todayCount) });
    main.appendChild(element('span', 'bot-service-caller-meta', callerPermissions(grant) + ' · ' + tr('{count} 次/分钟', '{count} requests/min', { count: formatNumber(grant.requestsPerMinute) }) + ' · ' + dailyText));
    var lifecycleParts = [
      tr('创建于 {time}', 'Created {time}', { time: grant.createdAt ? formatTime(grant.createdAt) : '—' }),
      tr('最后使用：{time}', 'Last used: {time}', { time: grant.lastUsedAt ? formatTime(grant.lastUsedAt) : tr('从未使用', 'Never used') }),
      tr('有效期：{expiry}', 'Expiry: {expiry}', { expiry: formatExpiry(grant.expiresAt) })
    ];
    main.appendChild(element('span', 'bot-service-caller-meta', lifecycleParts.join(' · ')));
    item.appendChild(main);
    var confirmRevoke = confirmation && confirmation.action === 'revoke' && confirmation.grantId === grant.id;
    if (confirmRevoke) {
      var confirm = element('span', 'bot-service-confirm');
      confirm.appendChild(element('span', '', tr('撤销后立即拒绝新请求并取消在途任务。', 'Revoking blocks new requests and cancels this caller’s active tasks.')));
      var cancel = createActionButton(tr('取消', 'Cancel'), 'cancel-confirm', publication.id, false);
      cancel.setAttribute('data-grant-id', grant.id);
      confirm.appendChild(cancel);
      var accept = createActionButton(tr('确认撤销', 'Revoke caller'), 'revoke', publication.id, false);
      accept.setAttribute('data-grant-id', grant.id);
      confirm.appendChild(accept);
      item.appendChild(confirm);
    } else {
      var revoke = createActionButton(tr('撤销', 'Revoke'), 'arm-revoke', publication.id, false);
      revoke.setAttribute('data-grant-id', grant.id);
      item.appendChild(revoke);
    }
    list.appendChild(item);
  }
  function renderWebPolicyForm(publication, container) {
    var wp = publication && publication.webPolicy && typeof publication.webPolicy === 'object'
      ? publication.webPolicy
      : { revision: 0, modelTools: [], directTools: [], profileId: null };
    var publicationId = String(publication.id || '');
    var revision = Number.isInteger(wp.revision) ? wp.revision : 0;
    var draft = webPolicyDrafts[publicationId];
    if (draft && draft.revision !== String(revision)) {
      delete webPolicyDrafts[publicationId];
      draft = null;
    }
    var modelTools = new Set(Array.isArray(wp.modelTools) ? wp.modelTools : []);
    var directTools = new Set(Array.isArray(wp.directTools) ? wp.directTools : []);
    var form = element('form', 'bot-service-web-policy-form');
    form.setAttribute('data-action', 'web-policy');
    form.dataset.publicationId = publicationId;
    form.dataset.policyRevision = String(revision);

    form.appendChild(element('span', 'bot-service-web-policy-title', tr('网页工具策略', 'Web tools policy')));
    function addPolicyToggle(name, labelText, checked) {
      var label = element('label', 'bot-service-readonly');
      var cb = element('input');
      cb.type = 'checkbox'; cb.name = name; cb.checked = draft ? draft[name] : checked;
      label.appendChild(cb);
      label.appendChild(element('span', '', labelText));
      form.appendChild(label);
    }
    addPolicyToggle('modelSearch', tr('模型搜索', 'Model search'), modelTools.has('web_search'));
    addPolicyToggle('modelRead', tr('模型读取', 'Model read'), modelTools.has('web_read'));
    addPolicyToggle('directSearch', tr('直调搜索', 'Direct search'), directTools.has('web_search'));
    addPolicyToggle('directRead', tr('直调读取', 'Direct read'), directTools.has('web_read'));

    var profileLabel = element('label', 'bot-service-web-policy-profile');
    profileLabel.appendChild(element('span', '', tr('配置 ID', 'Profile ID')));
    var profileInput = element('input');
    profileInput.type = 'text'; profileInput.name = 'profileId'; profileInput.maxLength = 80;
    profileInput.setAttribute('aria-invalid', 'false');
    profileInput.autocomplete = 'off'; profileInput.placeholder = 'deepseek';
    profileInput.value = draft ? draft.profileId : (typeof wp.profileId === 'string' && wp.profileId ? wp.profileId : 'deepseek');
    profileLabel.appendChild(profileInput);
    form.appendChild(profileLabel);

    var saveBtn = element('button', 'btn', tr('保存策略', 'Save policy'));
    saveBtn.type = 'submit';
    saveBtn.setAttribute('data-bot-service-action', '');
    saveBtn.setAttribute('data-action', 'web-policy');
    saveBtn.setAttribute('data-publication-id', String(publication.id || ''));
    setDisabledState(saveBtn, !publication.available);
    form.appendChild(saveBtn);
    container.appendChild(form);
  }
  function renderGrantForm(publication, container) {
    var pubId = String(publication.id || '');
    var form = element('form', 'bot-service-grant-form');
    form.setAttribute('data-action', 'grant');
    form.setAttribute('data-publication-id', pubId);
    var draft = ensureDraft(pubId);

    var nameLabel = element('label', 'bot-service-field');
    nameLabel.appendChild(element('span', '', tr('调用者名称', 'Caller name')));
    var name = element('input');
    name.type = 'text'; name.name = 'name'; name.maxLength = 80; name.required = true;
    name.setAttribute('aria-invalid', 'false');
    name.autocomplete = 'off'; name.value = draft.name;
    name.placeholder = tr('例如：飞书后端', 'e.g. Feishu backend');
    nameLabel.appendChild(name);
    var nameErr = element('span', 'bot-service-field-error');
    nameErr.id = 'bot-service-err-name-' + pubId;
    nameErr.hidden = true;
    nameLabel.appendChild(nameErr);
    form.appendChild(nameLabel);

    var permission = element('label', 'bot-service-readonly');
    var readOnly = element('input');
    readOnly.type = 'checkbox'; readOnly.name = 'readOnly'; readOnly.checked = draft.readOnly !== false;
    permission.appendChild(readOnly);
    permission.appendChild(element('span', '', tr('只读（不允许任务调用）', 'Read only (no task invocation)')));
    form.appendChild(permission);

    var rateLabel = element('label', 'bot-service-field');
    rateLabel.appendChild(element('span', '', tr('每分钟请求数', 'Requests per minute')));
    var rate = element('input');
    rate.type = 'number'; rate.name = 'requestsPerMinute'; rate.inputMode = 'numeric'; rate.min = '10'; rate.max = '600'; rate.step = '1';
    rate.required = true; rate.setAttribute('aria-invalid', 'false'); rate.value = draft.requestsPerMinute || '60';
    rateLabel.appendChild(rate);
    var rateErr = element('span', 'bot-service-field-error');
    rateErr.id = 'bot-service-err-rate-' + pubId;
    rateErr.hidden = true;
    rateLabel.appendChild(rateErr);
    form.appendChild(rateLabel);

    var expiryLabel = element('label', 'bot-service-field');
    expiryLabel.appendChild(element('span', '', tr('有效期', 'Expiry')));
    var expirySelect = element('select');
    expirySelect.name = 'expiresInDays';
    expirySelect.setAttribute('aria-invalid', 'false');
    [
      ['', tr('永不过期', 'Never expires')],
      ['7', tr('7 天', '7 days')],
      ['30', tr('30 天', '30 days')],
      ['90', tr('90 天', '90 days')]
    ].forEach(function (pair) {
      var opt = element('option', '', pair[1]);
      opt.value = pair[0];
      expirySelect.appendChild(opt);
    });
    expirySelect.value = draft.expiresInDays || '';
    expiryLabel.appendChild(expirySelect);
    form.appendChild(expiryLabel);

    var dailyLabel = element('label', 'bot-service-field');
    dailyLabel.appendChild(element('span', '', tr('每日上限', 'Daily cap')));
    var dailySelect = element('select');
    dailySelect.name = 'dailyRequestLimit';
    dailySelect.setAttribute('aria-invalid', 'false');
    [
      ['', tr('不限', 'Unlimited')],
      ['50', tr('50 次/天', '50/day')],
      ['200', tr('200 次/天', '200/day')],
      ['1000', tr('1000 次/天', '1000/day')]
    ].forEach(function (pair) {
      var opt = element('option', '', pair[1]);
      opt.value = pair[0];
      dailySelect.appendChild(opt);
    });
    dailySelect.value = draft.dailyRequestLimit || '';
    dailyLabel.appendChild(dailySelect);
    form.appendChild(dailyLabel);

    var grant = element('button', 'btn', tr('创建调用者', 'Create caller'));
    grant.type = 'submit'; grant.setAttribute('data-bot-service-action', ''); grant.setAttribute('data-action', 'grant');
    grant.setAttribute('data-publication-id', pubId);
    var unavailable = !publication.available;
    setDisabledState(grant, unavailable);
    form.appendChild(grant);

    var policyDirect = directToolScopes(publication);
    if (policyDirect.length > 0) {
      var directRow = element('div', 'bot-service-direct-tools');
      directRow.appendChild(element('span', 'bot-service-direct-tools-label', tr('或颁发仅网页工具令牌（替代只读/任务调用）：', 'Or grant direct web tools only (instead of Bot access):')));
      if (policyDirect.indexOf('web_search') >= 0) {
        var wsLabel = element('label', 'bot-service-readonly');
        var wsInput = element('input');
        wsInput.type = 'checkbox'; wsInput.name = 'directWebSearch'; wsInput.checked = !!draft.directWebSearch;
        wsLabel.appendChild(wsInput);
        wsLabel.appendChild(element('span', '', tr('网页搜索', 'Web search')));
        directRow.appendChild(wsLabel);
      }
      if (policyDirect.indexOf('web_read') >= 0) {
        var wrLabel = element('label', 'bot-service-readonly');
        var wrInput = element('input');
        wrInput.type = 'checkbox'; wrInput.name = 'directWebRead'; wrInput.checked = !!draft.directWebRead;
        wrLabel.appendChild(wrInput);
        wrLabel.appendChild(element('span', '', tr('网页读取', 'Web read')));
        directRow.appendChild(wrLabel);
      }
      form.appendChild(directRow);
    }

    container.appendChild(form);
  }
  function renderAgentPolicyForm(publication, container) {
    var pubId = String(publication.id || '');
    var policy = publication.agentPolicy || {};
    var draft = agentPolicyDrafts[pubId] || {
      billingProfileId: policy.billingProfileId || '',
      sandboxBackend: policy.sandboxBackend || 'auto',
      sandboxMode: policy.sandboxMode || 'read-only',
      maxTurnTimeoutSec: String(policy.maxTurnTimeoutSec || 180),
      maxConcurrent: String(policy.maxConcurrent || 2)
    };
    var form = element('form', 'bot-service-agent-policy-form');
    form.setAttribute('data-action', 'agent-policy');
    form.setAttribute('data-publication-id', pubId);

    var billingLabel = element('label', 'bot-service-field');
    billingLabel.appendChild(element('span', '', tr('计费 API 配置', 'Billing API profile')));
    var billingSel = element('select');
    billingSel.name = 'billingProfileId';
    billingSel.required = true;
    populateBillingSelect(billingSel, (snapshot && snapshot.billingProfiles) || [], draft.billingProfileId);
    billingLabel.appendChild(billingSel);
    form.appendChild(billingLabel);

    var backendLabel = element('label', 'bot-service-field');
    backendLabel.appendChild(element('span', '', tr('隔离沙箱', 'Sandbox backend')));
    var backendSel = element('select');
    backendSel.name = 'sandboxBackend';
    populateBackendSelect(backendSel, (snapshot && snapshot.sandboxBackends) || null, draft.sandboxBackend);
    backendLabel.appendChild(backendSel);
    form.appendChild(backendLabel);

    var modeLabel = element('label', 'bot-service-field');
    modeLabel.appendChild(element('span', '', tr('工作区写权限', 'Workspace access')));
    var modeSel = element('select');
    modeSel.name = 'sandboxMode';
    [
      ['read-only', tr('只读临时工作区', 'Read-only ephemeral')],
      ['workspace-write', tr('仅允许写临时工作区', 'Ephemeral workspace write')]
    ].forEach(function (pair) {
      var opt = element('option', '', pair[1]);
      opt.value = pair[0];
      modeSel.appendChild(opt);
    });
    modeSel.value = draft.sandboxMode === 'workspace-write' ? 'workspace-write' : 'read-only';
    modeLabel.appendChild(modeSel);
    form.appendChild(modeLabel);

    var timeoutLabel = element('label', 'bot-service-field');
    timeoutLabel.appendChild(element('span', '', tr('超时(秒)', 'Timeout(s)')));
    var timeoutInput = element('input');
    timeoutInput.type = 'number'; timeoutInput.name = 'maxTurnTimeoutSec';
    timeoutInput.min = '15'; timeoutInput.max = '600'; timeoutInput.step = '1'; timeoutInput.required = true;
    timeoutInput.value = String(draft.maxTurnTimeoutSec || 180);
    timeoutLabel.appendChild(timeoutInput);
    form.appendChild(timeoutLabel);

    var concurrentLabel = element('label', 'bot-service-field');
    concurrentLabel.appendChild(element('span', '', tr('最大并发', 'Max conc.')));
    var concurrentInput = element('input');
    concurrentInput.type = 'number'; concurrentInput.name = 'maxConcurrent';
    concurrentInput.min = '1'; concurrentInput.max = '8'; concurrentInput.step = '1'; concurrentInput.required = true;
    concurrentInput.value = String(draft.maxConcurrent || 2);
    concurrentLabel.appendChild(concurrentInput);
    form.appendChild(concurrentLabel);

    var submitBtn = element('button', 'btn', tr('保存约束策略', 'Save policy'));
    submitBtn.type = 'submit';
    form.appendChild(submitBtn);
    container.appendChild(form);
  }
  function renderPublication(publication) {
    var id = String(publication.id || '');
    var isConstrained = publication.shareMode === 'constrained' && !!publication.agentPolicy;
    var article = element('article', 'bot-service-publication');
    article.setAttribute('data-publication-id', id);
    var heading = element('header', 'bot-service-publication-heading');
    var title = element('span', 'bot-service-publication-title');
    title.appendChild(element('strong', '', String(publication.name || publication.botId || id)));
    if (isConstrained) {
      title.appendChild(element('span', 'bot-service-share-badge', tr('约束共享版 Codex', 'Constrained Codex')));
    }
    if (publication.botId) title.appendChild(element('code', '', String(publication.botId)));
    heading.appendChild(title);
    var status = element('span', 'bot-service-publication-state', publication.available ? tr('可用', 'Available') : tr('不可用', 'Unavailable'));
    status.dataset.state = publication.available ? 'ready' : 'idle';
    heading.appendChild(status);
    var actions = element('div', 'bot-service-publication-actions');
    var autoStartPubId = snapshot && snapshot.autoStart && typeof snapshot.autoStart.publicationId === 'string' ? snapshot.autoStart.publicationId : '';
    var pubCount = snapshot && Array.isArray(snapshot.publications) ? snapshot.publications.length : 0;
    if (confirmation && confirmation.action === 'remove' && confirmation.publicationId === id) {
      var confirmRemove = element('span', 'bot-service-confirm');
      confirmRemove.appendChild(element('span', '', tr('移除会撤销此发布的所有调用者。', 'Removing this publication revokes all of its callers.')));
      var cancel = createActionButton(tr('取消', 'Cancel'), 'cancel-confirm', id, false);
      confirmRemove.appendChild(cancel);
      confirmRemove.appendChild(createActionButton(tr('确认移除', 'Remove BOT'), 'remove', id, false));
      actions.appendChild(confirmRemove);
    } else {
      if (autoStartPubId === id) {
        actions.appendChild(createActionButton(tr('取消自动启动', 'Disable auto-start'), 'clear-auto-start', id, false));
      } else if (pubCount === 1) {
        actions.appendChild(createActionButton(tr('设为自动启动', 'Set auto-start'), 'set-auto-start', id, !publication.available));
      }
      actions.appendChild(createActionButton(tr('移除', 'Remove'), 'arm-remove', id, false));
    }
    heading.appendChild(actions);
    article.appendChild(heading);

    if (isConstrained) {
      var policy = publication.agentPolicy;
      var effectiveBackend = publication.resolvedSandboxBackend || policy.sandboxBackend || 'auto';
      article.appendChild(element('p', 'bot-service-codex-summary',
        tr('隔离保障：空临时工作区 · 无个人记忆/工程/MCP · 沙箱：{backend} ({mode}) · 计费：{profile}',
          'Isolation: Ephemeral empty workspace · No personal memory/projects/MCP · Sandbox: {backend} ({mode}) · Billing: {profile}',
          { backend: effectiveBackend, mode: policy.sandboxMode || 'read-only', profile: policy.billingProfileId || '—' })));
    }
    if (!publication.available) {
      if (isConstrained) {
        article.appendChild(element('p', 'bot-service-field-note', publication.sandboxError || reasonText('CONSTRAINED_BILLING_KEY_REQUIRED')));
      } else {
        var bot = findBot(publication.botId);
        article.appendChild(element('p', 'bot-service-field-note', reasonText(bot && bot.reason)));
      }
    }

    var addresses = element('div', 'bot-service-addresses');
    addresses.appendChild(makeAddress('API', String(publication.apiUrl || ''), 'api', id));
    addresses.appendChild(makeAddress('MCP', String(publication.mcpUrl || ''), 'mcp', id));
    if (snapshot && snapshot.agUiEnabled === true && snapshot.running && typeof publication.agUiUrl === 'string' && publication.agUiUrl) {
      addresses.appendChild(makeAddress('AG-UI', publication.agUiUrl, 'ag-ui', id));
    }
    if (snapshot && snapshot.openAIChatEnabled === true && snapshot.running && typeof snapshot.url === 'string' && snapshot.url) {
      addresses.appendChild(makeAddress('Base URL', publication.openAIBaseUrl || (snapshot.url + '/v1'), 'openai-base', id));
      addresses.appendChild(makeAddress('Model ID', id, 'openai-model', id));
      addresses.appendChild(makeAddress('Chat API', snapshot.url + '/v1/chat/completions', 'openai-chat', id));
    }
    article.appendChild(addresses);
    if (isConstrained) renderAgentPolicyForm(publication, article);
    else renderWebPolicyForm(publication, article);

    var grants = Array.isArray(publication.grants) ? publication.grants : [];
    var callersHeading = element('div', 'bot-service-callers-heading');
    callersHeading.appendChild(element('h5', '', tr('调用者', 'Callers')));
    callersHeading.appendChild(element('span', 'bot-service-field-note', tr('可为不同好友或客户端分别授权', 'Create a separate grant for each friend or client')));
    article.appendChild(callersHeading);
    if (oneTimeBanner && oneTimeBanner.publicationId === id && oneTimeBanner.token) {
      var banner = element('div', 'bot-service-token-banner');
      banner.setAttribute('role', 'region');
      banner.setAttribute('aria-label', tr('一次性密钥提醒', 'One-time key notice'));
      var bannerHead = element('div', 'bot-service-token-banner-head');
      bannerHead.appendChild(element('span', 'bot-service-token-banner-title',
        tr('新调用者「{name}」已创建（仅此一次显示，刷新或离开后不再可见）', 'Caller "{name}" created (shown once; disappears after refresh or leaving)', { name: oneTimeBanner.name || '—' })));
      var bannerActions = element('div', 'bot-service-token-banner-actions');
      var copyBannerBtn = createActionButton(oneTimeBanner.copied ? tr('✓ 已复制', '✓ Copied') : tr('复制密钥', 'Copy key'), 'copy-token-banner', id, false);
      copyBannerBtn.classList.add('primary');
      bannerActions.appendChild(copyBannerBtn);
      if (oneTimeBanner.canChat) {
        var copySnippetBtn = createActionButton(oneTimeBanner.copiedSnippet ? tr('✓ 已复制接入配置', '✓ Copied OpenAI config') : tr('复制 OpenAI 接入配置', 'Copy OpenAI config'), 'copy-openai-snippet-banner', id, false);
        bannerActions.appendChild(copySnippetBtn);
      }
      bannerActions.appendChild(createActionButton(tr('收起', 'Dismiss'), 'dismiss-token-banner', id, false));
      bannerHead.appendChild(bannerActions);
      banner.appendChild(bannerHead);
      banner.appendChild(element('code', 'bot-service-token-banner-code', oneTimeBanner.token));
      article.appendChild(banner);
    }
    if (grants.length) {
      var list = element('ul', 'bot-service-caller-list');
      grants.forEach(function (grant) { renderGrant(publication, grant, list); });
      article.appendChild(list);
    } else {
      article.appendChild(element('p', 'bot-service-field-note', tr('还没有调用者。', 'No callers yet.')));
    }
    renderGrantForm(publication, article);
    var tombstones = Array.isArray(publication.revokedGrants) ? publication.revokedGrants : [];
    if (tombstones.length) {
      var details = element('details', 'bot-service-tombstones');
      details.appendChild(element('summary', '', tr('已撤销 / 已过期记录 ({count})', 'Revoked / expired records ({count})', { count: formatNumber(tombstones.length) })));
      var tList = element('ul', 'bot-service-tombstone-list');
      tombstones.forEach(function (entry) {
        var row = element('li', 'bot-service-tombstone-item');
        var reasonLabel = entry.reason === 'expired' ? tr('已过期', 'Expired') : tr('已撤销', 'Revoked');
        var suffixText = entry.keySuffix ? '••••' + String(entry.keySuffix) : '—';
        var topLine = element('span', 'bot-service-tombstone-top');
        topLine.appendChild(element('strong', '', String(entry.name || entry.id || '—')));
        topLine.appendChild(element('code', 'bot-service-key-suffix', suffixText));
        topLine.appendChild(element('span', 'bot-service-tombstone-reason', reasonLabel));
        row.appendChild(topLine);
        row.appendChild(element('span', 'bot-service-caller-meta',
          tr('创建于 {created} · 失效于 {revoked}', 'Created {created} · Ended {revoked}', {
            created: entry.createdAt ? formatTime(entry.createdAt) : '—',
            revoked: formatTime(entry.revokedAt)
          })));
        tList.appendChild(row);
      });
      details.appendChild(tList);
      article.appendChild(details);
    }
    renderRecent(publication, article);
    return article;
  }
  function renderPublications() {
    saveAllDrafts();
    publicationsHost.querySelectorAll('.bot-service-web-policy-form').forEach(function (form) {
      var controls = form.elements;
      webPolicyDrafts[form.dataset.publicationId] = {
        revision: form.dataset.policyRevision,
        modelSearch: controls.namedItem('modelSearch').checked,
        modelRead: controls.namedItem('modelRead').checked,
        directSearch: controls.namedItem('directSearch').checked,
        directRead: controls.namedItem('directRead').checked,
        profileId: controls.namedItem('profileId').value
      };
    });
    publicationsHost.querySelectorAll('.bot-service-agent-policy-form').forEach(function (form) {
      var controls = form.elements;
      agentPolicyDrafts[form.dataset.publicationId] = {
        billingProfileId: controls.namedItem('billingProfileId').value,
        sandboxBackend: controls.namedItem('sandboxBackend').value,
        sandboxMode: controls.namedItem('sandboxMode').value,
        maxTurnTimeoutSec: controls.namedItem('maxTurnTimeoutSec').value,
        maxConcurrent: controls.namedItem('maxConcurrent').value
      };
    });
    var publications = snapshot && Array.isArray(snapshot.publications) ? snapshot.publications : [];
    Object.keys(webPolicyDrafts).forEach(function (id) {
      if (!publications.some(function (publication) { return publication.id === id; })) delete webPolicyDrafts[id];
    });
    Object.keys(agentPolicyDrafts).forEach(function (id) {
      if (!publications.some(function (publication) { return publication.id === id; })) delete agentPolicyDrafts[id];
    });
    publicationsHost.replaceChildren();
    emptyPublications.hidden = publications.length > 0;
    publications.forEach(function (publication) { publicationsHost.appendChild(renderPublication(publication)); });
    syncActions();
  }
  function render() {
    renderServiceState();
    byId('bot-service-start').hidden = !!(snapshot && snapshot.running);
    byId('bot-service-stop').hidden = !loaded || !(snapshot && snapshot.running);
    setDisabledState(byId('bot-service-stop'), !loaded || !snapshot || !snapshot.running);
    if (loaded && snapshot && !portDirty) portInput.value = String(snapshot.port || 4818);
    renderMetrics();
    renderBots();
    renderAgUiSetting();
    renderOpenAIChatSetting();
    renderAutoStartSetting();
    syncPort();
    renderPublications();
  }

  function focusRequestedPublication() {
    if (!requestedBotId || !isAppsVisible()) return;
    var bot = findBot(requestedBotId);
    var publication = snapshot?.publications?.find(function (item) { return item.botId === requestedBotId; });
    requestedBotId = '';
    var target = publication && Array.from(publicationsHost.children).find(function (item) {
      return item.dataset.publicationId === publication.id;
    });
    if (!target && bot?.available) {
      botSelect.value = bot.id;
      renderBots(); syncActions();
      target = botSelect;
    }
    if (!target) {
      target = byId('bot-service-settings');
      if (bot) showMessage(bot.name + ' · ' + reasonText(bot.reason), 'error');
    }
    if (publication && target !== botSelect) target.tabIndex = -1;
    target.scrollIntoView({ block:'start' });
    target.focus({ preventScroll:true });
  }

  function focusPublication(botId) {
    if (!botSelect || !isAppsVisible()) return;
    requestedBotId = String(botId || '');
    if (pending) return;
    if (loaded) focusRequestedPublication();
    else refreshStatus();
  }

  // This list projects the local owner directory and the same publication snapshot
  // used by the editor below. Opening a disclosure never starts a service.
  var dispatchDirectory = null, directoryRevision = 0, directoryExpanded = false;

  function listAction(label, action) {
    var button = element('button', 'btn', label);
    button.type = 'button';
    button.addEventListener('click', action);
    return button;
  }
  function revealSetting(target) {
    if (!target) return;
    if (target.tabIndex < 0) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
  }
  function bridgeConfig(client) {
    var command = dispatchDirectory?.mcpCommand;
    if (!command) return '';
    return client === 'codex' ? '[mcp_servers.openbot]\ncommand = ' + JSON.stringify(command)
      : JSON.stringify({ mcpServers: { openbot: { command: command } } }, null, 2);
  }

  function focusScenario(modeId,scenarioId) {
    var mode=root.BotAsScenarios.find(function(entry){return entry.id===modeId;});
    var select=byId('bot-as-for-'+modeId);
    if(!mode || !select)return;
    byId('bot-as-'+modeId).open=true;
    syncConnectionPane();
    if(scenarioId && mode.scenarios.some(function(item){return item.id===scenarioId;})){
      select.value=scenarioId;
      renderScenario(mode,select,select.nextElementSibling);
    }
    revealSetting(scenarioId?select:byId('bot-as-'+modeId+'-row'));
  }
  function scenarioAction(mode,item,detail) {
    var action = item.action;
    if (!action) return;
    if (['codex', 'gemini', 'antigravity', 'bridge'].includes(action)) {
      var snippet = action === 'bridge' ? dispatchDirectory?.mcpCommand : bridgeConfig(action);
      if (!snippet) return;
      var disclosure = element('details', 'bot-as-config');
      disclosure.appendChild(element('summary', '', tr('查看本机接入配置', 'View local configuration')));
      disclosure.appendChild(element('pre', '', snippet));
      var feedback = element('span', 'bot-as-feedback');
      feedback.setAttribute('role', 'status');
      disclosure.appendChild(listAction(tr('复制配置','Copy configuration'), function () {
        copyText(snippet, tr('已复制','Copied'), feedback);
      }));
      disclosure.appendChild(feedback);
      detail.appendChild(disclosure);
      return;
    }
    var labels = {
      chat: tr('打开聊天 API 设置', 'Open Chat API settings'),
      feishu: tr('设置飞书连接', 'Configure Feishu'),
      weixin: tr('设置微信 ClawBot', 'Configure WeChat ClawBot'),
      grants: item.id === 'subscription' ? tr('管理限时访问', 'Manage timed access') : tr('管理调用凭据', 'Manage caller access'),
      service: tr('打开发布设置', 'Open publication settings'),
      tools: tr('配置工具权限', 'Configure tool permissions')
    };
    detail.appendChild(listAction(labels[action], function () {
      if (action === 'feishu' || action === 'weixin') {
        root.OpenBotDialogs.openLinkedSection('channels',tr('返回接入场景','Back to connection scenario'),function(){
          root.OpenBotDialogs.settings('apps',false,true);
          focusScenario(mode.id,item.id);
        });
        revealSetting(byId(action === 'feishu' ? 'feishu-interconnect-section' : 'weixin-clawbot-panel'));
        return;
      }
      var article = Array.from(publicationsHost.children).find(function (node) {
        return snapshot?.publications?.some(function (p) { return p.id === node.dataset.publicationId && p.botId === root.activeBot?.()?.id; });
      });
      if(!article && (action==='grants' || action==='tools')){
        if(!loaded || !snapshot || snapshot.error){
          showMessage(tr('发布状态尚未确认，请先刷新服务状态。','Refresh service status to check this Bot’s publication.'),'info');
          revealSetting(byId('bot-service-refresh'));
          return;
        }
        var bot=root.activeBot?.();
        var hint=tr('请先发布当前 Bot，再配置','Publish the current Bot before configuring ')+
          (action==='grants'?tr('调用凭据。','caller access.'):tr('工具权限。','tool permissions.'));
        if(bot){
          var available=findBot(bot.id);
          if(available && !available.available)hint+=' '+reasonText(available.reason);
          if(available?.available && !botSelect.disabled){
            botSelect.value=available.id;
            renderBots();syncActions();
          }
        }
        var guidance=detail.querySelector('.bot-as-action-guidance');
        if(!guidance){
          guidance=element('p','bot-as-action-guidance');
          guidance.setAttribute('role','status');detail.appendChild(guidance);
        }
        guidance.textContent=hint;showMessage(hint,'info');
        revealSetting(!botSelect.disabled?botSelect:serviceSection);
        return;
      }
      var target = action === 'chat' ? openAIChatEnabledInput : null;
      if (article && action === 'grants') target = article.querySelector('.bot-service-grant-form [name="name"]');
      if (article && action === 'tools') target = article.querySelector(item.id === 'read' ? '[name="directRead"]' : '[name="directSearch"]');
      revealSetting(target && !target.disabled ? target : serviceSection);
    }));
  }

  const scenarioLogos = {
    codex: 'codex.png',
    gemini: 'gemini.png',
    antigravity: 'antigravity.png',
    chatbox: 'chatbox.png',
    'cherry-studio': 'cherry-studio.png',
    feishu: 'feishu.png',
    clawbot: 'wechat.png',
    'wechat-kf': 'wechat-kf.png',
    apps: 'mcp.png',
    remote: 'mcp.png'
  };

  const clientChecks = {
    gemini: {
      version: '0.71.1',
      date: '2026-11-30',
      status: ['子智能体派单已实测', 'Subagent dispatch verified'],
      observations: [
        ['派发前，Gemini CLI 会请求工具运行许可。实测选择了「仅本次允许」。',
          'Gemini CLI asked for permission to run the dispatch tool. We selected Allow once.'],
        ['终端显示 MCP 调用和受理状态。用同一个请求 ID 查询，能看到完成状态与 Bot 原回复。',
          'The terminal showed the MCP call and accepted task. Looking up the same request ID returned the completed status and Bot reply.'],
        ['Gemini CLI 列出了 MCP Apps 资源，本次任务的状态和回复以终端文本显示。',
          'Gemini CLI listed MCP Apps resources and displayed the task status and reply as terminal text.']
      ],
      screenshots: [
        { file: 'gemini-completed.png', caption: ['同一任务的受理与完成回执', 'Accepted and completed receipts for the same task'] },
        { file: 'gemini-approval.png', caption: ['工具运行许可', 'Tool permission prompt'] }
      ]
    },
    antigravity: {
      version: '1.5.20',
      date: '2026-12-01',
      status: ['子智能体派单已实测', 'Subagent dispatch verified'],
      observations: [
        ['将「查看本机接入配置」JSON 原样写入 ~/.gemini/config/mcp_config.json 后，agy mcp list 直接识别为启用的 openbot stdio 服务。',
          'Copying the local configuration JSON into ~/.gemini/config/mcp_config.json registers openbot as an enabled stdio server in agy mcp list.'],
        ['调用 openbot/openbot_dispatch 等 MCP 工具前，Antigravity CLI 会弹出工具运行许可；实测选择「1. Yes, allow tool call」单次放行。',
          'Antigravity CLI prompted for permission before running openbot/openbot_dispatch. We selected "1. Yes, allow tool call" for a single-run approval.'],
        ['终端支持按 Ctrl+O 展开 openbot_bots、openbot_dispatch 与 openbot_task 调用记录；凭同一请求 ID 查询返回完成状态与 Bot 原回复（以终端文本呈现）。',
          'Pressing Ctrl+O expanded the openbot_bots, openbot_dispatch and openbot_task tool calls. Querying the same request ID returned the completed status and Bot reply as terminal text.']
      ],
      screenshots: [
        { file: 'antigravity-completed.png', caption: ['同一任务的 MCP 调用记录与完成回执', 'MCP tool call trace and completed receipt for the same task'] },
        { file: 'antigravity-approval.png', caption: ['工具运行许可', 'Tool permission prompt'] }
      ]
    },
    chatbox: {
      version: '1.24.4',
      date: '2026-11-30',
      status: ['Chat API 直连已实测', 'Direct Chat API verified'],
      observations: [
        ['对话窗口把 Bot 回复排成 Markdown 编号清单，追问以普通消息显示，可在输入框继续回答。',
          'The chat rendered a numbered Markdown list and a plain-text follow-up you can answer in the composer.'],
        ['回复下方有复制等操作，实测可以展开右侧会话设置，查看流式输出开关。',
          'Copy is available below the reply. Opening the conversation settings showed the streaming toggle.'],
        ['本次接收了 SSE 数据。Bot 先完成回复，服务再把全文分段发给 Chatbox。',
          'The client received SSE. Bot Studio sent the completed reply in separate events.']
      ],
      screenshots: [
        { file: 'chatbox-chat.png', caption: ['原生聊天中的清单与追问', 'Numbered list and follow-up in the chat'] },
        { file: 'chatbox-panel.png', caption: ['会话设置中的流式输出开关', 'Streaming toggle in conversation settings'] }
      ]
    },
    'cherry-studio': {
      version: '2.2.5',
      date: '2026-11-30',
      status: ['Chat API 对话已实测', 'Chat API conversation verified'],
      observations: [
        ['从左栏「对话」使用发布模型。进入「工作」时，助手附带的工具参数会被文字接口拒绝。',
          'Use the published model from Conversations. The Work assistant sends tool parameters that the text endpoint rejects.'],
        ['原生聊天显示 Markdown 编号清单和普通文本追问，回复下方有复制、朗读、重新生成和更多信息。',
          'The chat rendered a numbered Markdown list and a plain-text follow-up, with copy, read-aloud, regenerate and message details below it.'],
        ['实测可展开消息的分支管理，再收起并回到同一条回复。',
          'We opened and closed the message branch controls and returned to the same reply.'],
        ['回复通过 SSE 分段到达。自动生成会话名另行请求模型，本次该请求返回模型不可用。',
          'The reply arrived over SSE. The separate request to auto-name the conversation returned model unavailable.']
      ],
      screenshots: [
        { file: 'cherry-chat.png', caption: ['对话入口的回复与消息操作', 'Conversation reply and message actions'] },
        { file: 'cherry-branch.png', caption: ['消息的分支管理', 'Message branch controls'] }
      ]
    }
  };

  function showClientScreenshot(item, check, thumbnail, image) {
    const dialog = element('dialog', 'app-observation-dialog bot-as-check-dialog');
    dialog.setAttribute('aria-label', image.alt);
    const header = element('div', 'app-observation-dialog-header');
    const close = element('button', 'app-observation-dialog-close', tr('关闭', 'Close'));
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    header.append(element('strong', '', item.name + ' ' + check.version), close);
    const full = element('img');
    full.src = image.src;
    full.alt = image.alt;
    dialog.append(header, full);
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (thumbnail.isConnected) thumbnail.focus();
    }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  function appendClientCheck(disclosure, item, check) {
    disclosure.appendChild(element('p', 'bot-as-check-version', item.name + ' ' + check.version + ' · ' + check.date));
    const observations = element('ul', 'bot-as-check-observations');
    for (const [zh, en] of check.observations) {
      observations.appendChild(element('li', '', tr(zh, en)));
    }
    disclosure.appendChild(observations);
    for (const resource of check.screenshots) {
      const caption = tr(...resource.caption);
      const thumbnail = element('button', 'bot-as-check-thumbnail');
      thumbnail.type = 'button';
      thumbnail.setAttribute('aria-label', tr('放大截图', 'Enlarge screenshot') + ' · ' + caption);
      thumbnail.setAttribute('aria-haspopup', 'dialog');
      const image = element('img');
      image.alt = caption;
      image.loading = 'lazy';
      image.src = 'assets/client-checks/' + resource.file;
      thumbnail.append(image, element('span', 'bot-as-check-caption', caption));
      thumbnail.addEventListener('click', () => showClientScreenshot(item, check, thumbnail, image));
      disclosure.appendChild(thumbnail);
    }
  }

  function renderScenario(mode, select, detail) {
    var item = mode.scenarios.find(function (entry) { return entry.id === select.value; });
    const logo = select.parentElement.querySelector('.bot-as-for-logo');
    const asset = scenarioLogos[item?.id];
    logo.hidden = !asset;
    if (asset) logo.src = 'assets/scenario-logos/' + asset;
    else logo.removeAttribute('src');
    detail.replaceChildren();
    if (!item) return;
    const check = clientChecks[item.id];
    detail.appendChild(element('span', 'bot-as-availability', check ? tr(...check.status) : tr(item.status, item.english.status)));
    const instruction = item.id === 'cherry-studio'
      ? tr('在模型服务商添加 OpenAI 兼容服务，填写地址和调用密钥，同步或手动添加发布 ID，再到左栏「对话」选择发布模型。',
        'Add an OpenAI-compatible provider with the service URL and caller key. Sync or add the publication ID and choose it in Conversations.')
      : tr(item.instruction, item.english.instruction);
    detail.appendChild(element('p', '', instruction));
    scenarioAction(mode, item, detail);
    var interaction = element('details', 'bot-as-config bot-as-interaction');
    if (check) {
      interaction.appendChild(element('summary', '', tr('客户端实测与截图', 'Client test and screenshot')));
      appendClientCheck(interaction, item, check);
    } else {
      interaction.appendChild(element('summary', '', tr('宿主中的交互', 'Interaction in the host')));
      interaction.appendChild(element('p', '', tr(mode.interaction, mode.interactionEn)));
    }
    detail.appendChild(interaction);
  }

  function mountModeIdentity(mode) {
    const summary = byId('bot-as-' + mode.id + '-row');
    const brand = root.OpenBotAgentBrand;
    if (!summary || !brand?.createClientMark || summary.querySelector('.ob-mode-mark')) return;
    const icons = { subagent:'dispatch', api:'chat', 'agent-api':'organization', tool:'terminal' };
    const mark = element('span', 'ob-mode-mark');
    mark.setAttribute('aria-hidden', 'true');
    if (mode.id === 'mcp') mark.appendChild(brand.createClientMark(root.document, 'mcp', { size: 22 }));
    else if (root.OpenBotIcons) mark.innerHTML = root.OpenBotIcons.svg(icons[mode.id], true);
    summary.prepend(mark);
    if (!['subagent','api'].includes(mode.id)) return;
    const clients = summary.querySelector('.bot-as-label small');
    const group = element('small', 'ob-scenario-clients');
    const seen = new Set();
    mode.scenarios.forEach(function (item) {
      const id = ['wechat-kf','clawbot'].includes(item.id) ? 'weixin' : item.id;
      if (seen.has(id)) return;
      seen.add(id);
      const label = id === 'weixin' ? tr('微信','WeChat') : tr(item.name,item.english.name);
      const client = element('span', 'ob-scenario-client');
      client.append(brand.createClientMark(root.document, id, { size:16 }), root.document.createTextNode(label));
      group.appendChild(client);
    });
    if (group.childElementCount) clients.replaceWith(group);
  }
  function visibleBotIdentity(bot, showName) {
    const match = root.botById?.(bot.id);
    return root.OpenBotAgentBrand?.createBotAgentIdentity?.(root.document, {
      bot: { id:bot.id, name:bot.name, avatar:match?.avatar, color:match?.color },
      showBotName: showName
    });
  }
  // Use the same controls and disclosures at all sizes, so a draft, a preview
  // or an in-flight operation survives a resize. No duplicate IDs or requests.
  let connectionPane;
  function syncConnectionPane() {
    if (!connectionPane) return;
    const { layout, entries, pane, title, skins } = connectionPane;
    const width = layout.clientWidth;
    if (!width) return;
    const split = width >= 750;
    const active = entries.find(entry => entry.item.open);
    const focused = root.document.activeElement;
    const inDetail = entries.some(entry => entry.body.contains(focused));
    layout.dataset.split = String(split);
    const side = split && active;
    pane.hidden = !side;
    skins.hidden = !!side;
    for (const entry of entries) {
      const target = side === entry ? pane : entry.item;
      if (entry.body.parentNode !== target) target.appendChild(entry.body);
      entry.summary.setAttribute('aria-controls', entry.body.id);
      if (entry === side) {
        title.textContent = entry.summary.querySelector('strong')?.textContent || '';
        pane.dataset.mode = entry.mode;
      }
    }
    if (inDetail && active?.body.contains(focused) && focused !== root.document.activeElement) {
      focused.focus({preventScroll:true});
    }
  }
  function showSkinPreview(returnFocus) {
    if (!connectionPane) return;
    const chosen = connectionPane.entries.find(entry => entry.item.open);
    if (chosen) chosen.item.open = false;
    syncConnectionPane();
    if (returnFocus === true && chosen) chosen.summary.focus({preventScroll:true});
  }
  function setupConnectionPane() {
    const layout = byId('set-apps-connect-layout');
    const pane = byId('bot-as-pane');
    const skins = byId('mcp-ui-skin-settings');
    if (!layout || !pane || !skins || connectionPane) return;
    const entries = root.BotAsScenarios.map(mode => {
      const item = byId('bot-as-' + mode.id);
      const summary = byId(item.id + '-row');
      const body = item.querySelector('.bot-as-detail');
      body.id = item.id + '-options';
      item.addEventListener('toggle', syncConnectionPane);
      summary.addEventListener('keydown', event => {
        if ((event.key === 'Enter' || event.key === ' ') && !item.open && !event.repeat && !event.isComposing) {
          event.preventDefault();
          item.open = true;
          syncConnectionPane();
          if (body.parentNode === pane) byId('bot-as-for-' + mode.id)?.focus({preventScroll:true});
        }
      });
      return {item, summary, body, mode:mode.id};
    });
    connectionPane = {layout, entries, pane, skins, title:byId('bot-as-pane-title')};
    byId('bot-as-pane-close').addEventListener('click', () => showSkinPreview(true));
    layout.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented ||
          event.altKey || event.metaKey || event.ctrlKey || !entries.some(entry => entry.item.open)) return;
      event.preventDefault();
      event.stopPropagation();
      showSkinPreview(true);
    });
    if (root.ResizeObserver) {
      connectionPane.observer = new root.ResizeObserver(syncConnectionPane);
      connectionPane.observer.observe(layout);
    } else root.addEventListener('resize', syncConnectionPane);
    syncConnectionPane();
  }

  function mountScenarios() {
    root.BotAsScenarios.forEach(function (mode) {
      mountModeIdentity(mode);
      var body = byId('bot-as-' + mode.id).querySelector('.bot-as-detail');
      var section = element('div', 'bot-as-for');
      var label = element('label', '', tr('适用对象', 'For'));
      var select = element('select');
      select.id = 'bot-as-for-' + mode.id;
      label.htmlFor = select.id;
      mode.scenarios.forEach(function (item) {
        var option = element('option', '', tr(item.name, item.english.name));
        option.value = item.id;
        select.appendChild(option);
      });
      var detail = element('div', 'bot-as-scenario-detail');
      const logo = element('img', 'bot-as-for-logo');
      logo.alt = '';
      logo.hidden = true;
      section.append(label, logo, select, detail);
      body.prepend(section);
      select.addEventListener('change', function () { renderScenario(mode, select, detail); });
      renderScenario(mode, select, detail);
    });
  }

  function listLine(container, title, detail) {
    var line = element('div', 'bot-as-line');
    line.appendChild(element('strong', '', title));
    if (detail) line.appendChild(element('span', '', detail));
    container.appendChild(line);
    return line;
  }
  function renderDirectory() {
    var state = byId('bot-as-subagent-state'), content = byId('bot-as-subagent-content');
    if (!state || !content) return;
    content.replaceChildren();
    var filter = byId('bot-as-filter');
    var more = byId('bot-as-more');
    more.textContent = directoryExpanded ? tr('收起','Show less') : tr('更多','More');
    more.setAttribute('aria-expanded', String(directoryExpanded));
    filter.hidden = !directoryExpanded || !dispatchDirectory?.running;
    more.hidden = dispatchDirectory?.running !== true && !directoryExpanded;
    if (!dispatchDirectory || !dispatchDirectory.running) {
      state.textContent = dispatchDirectory ? tr('派单桥未运行','Bridge offline') : tr('状态未确认','Status unknown');
      content.appendChild(element('p', '', tr('检查桌面派单桥后可刷新目录。','Check the desktop dispatch bridge, then refresh the directory.')));
      return;
    }
    var bots = dispatchDirectory.bots;
    var activeId = root.activeBot?.()?.id;
    var active = bots.find(function (bot) { return bot.id === activeId; });
    state.textContent = active ? (active.textAvailable ? tr('可派单','Available') : tr('文字派单不可用','Text tasks unavailable')) : tr('按需查看','On demand');
    var query = filter.value.trim().toLocaleLowerCase();
    bots.filter(function (bot) {
      return bot.name.toLocaleLowerCase().includes(query) || bot.id.toLocaleLowerCase().includes(query);
    }).forEach(function (bot) {
      var row=element('details','bot-as-config');
      var summary=element('summary','bot-as-line');
      summary.append(visibleBotIdentity(bot, true) || element('strong','',bot.name),element('span','',bot.textAvailable ? tr('可派文字任务','Text tasks')
        : bot.workspaceAvailable ? tr('仅限工程','Workspace only') : tr('暂不可派单','Unavailable')));
      var idText=element('pre'),status=element('span','bot-as-feedback');
      status.setAttribute('role','status');
      var copy=listAction(tr('复制 Bot ID','Copy Bot ID'),function(){copyText(bot.id,tr('已复制','Copied'),status);});
      idText.appendChild(element('code','',bot.id));
      row.append(summary,idText,copy,status);
      content.appendChild(row);
    });
    if (!content.children.length) content.appendChild(element('p', '', query ? tr('没有匹配的 Bot。','No matching Bots.') : directoryExpanded ? tr('当前目录中还没有 Bot。','No Bots in this directory.') : tr('当前没有选中可查看的 Bot。','No Bot selected in this directory.')));
  }
  async function refreshDirectory() {
    var revision = ++directoryRevision;
    var next = null;
    try {
      var result = await readBridgeMethod('botDispatchDirectory')(directoryExpanded ? { all: true } : { botId: root.activeBot?.()?.id });
      if (result && typeof result.running === 'boolean' && Array.isArray(result.bots)) next = result;
    } catch (_) { /* An unavailable directory is distinct from an empty one. */ }
    if (revision !== directoryRevision) return;
    var previousCommand = dispatchDirectory?.mcpCommand;
    dispatchDirectory = next;
    if (previousCommand !== next?.mcpCommand) {
      root.BotAsScenarios.filter(function (mode) { return mode.id === 'subagent' || mode.id === 'mcp'; }).forEach(function (mode) {
        var select = byId('bot-as-for-' + mode.id);
        if (select) renderScenario(mode, select, select.nextElementSibling);
      });
    }
    renderDirectory();
  }
  function renderCallingModes(data) {
    if (!byId('bot-as-settings')) return;
    var publications = Array.isArray(data?.publications) ? data.publications : [];
    var endpoints = publications.filter(function (p) { return p.mcpUrl; });
    var eligible = publications.filter(function (p) { return p.shareMode !== 'constrained'; });
    var toolCount = eligible.filter(function (p) { return directToolScopes(p).length > 0; }).length;
    const publicationCount = publications.length ? tr('已发布 {count} 个','{count} published',{count:publications.length}) : tr('尚未发布','Not published');
    byId('bot-as-agent-api-state').textContent = !data || data.error ? tr('状态未确认','Status unknown') : publicationCount;
    ['api','mcp','tool'].forEach(function (mode) {
      var state = byId('bot-as-' + mode + '-state');
      var body = byId('bot-as-' + mode + '-content');
      body.replaceChildren();
      if (!data || data.error) {
        state.textContent = tr('状态未确认','Status unknown');
        body.appendChild(element('p','',tr('刷新服务状态后再查看配置。','Refresh service status to view settings.')));
        return;
      }
      if (mode === 'api') {
        const serviceState = data.running ? tr('运行中','Running') : tr('已停止','Stopped');
        state.textContent = publications.length ? serviceState + ' · ' + publicationCount : serviceState;
        body.appendChild(element('p','',tr('API 与 MCP 共用发布服务。可在服务设置中管理监听端口、发布和调用者凭据。','API and MCP share the publication service. Manage its port, publications and caller credentials in service settings.')));
        body.appendChild(listAction(tr('管理发布服务','Manage service'), function () { revealSetting(serviceSection); }));
        return;
      }
      if (mode === 'mcp') {
        state.textContent = endpoints.length ? tr('{count} 个地址','{count} endpoints',{count:endpoints.length}) : tr('暂无地址','No endpoints');
        if (endpoints.length) {
          var feedback = element('p','bot-as-feedback'); feedback.setAttribute('role','status');
          endpoints.forEach(function (p) {
            var line = listLine(body, p.name, p.available ? '' : tr('Bot 暂不可用','Bot unavailable'));
            line.appendChild(element('code','',p.mcpUrl));
            line.appendChild(listAction(tr('复制地址','Copy address'), function () { copyText(p.mcpUrl, tr('地址已复制。','Address copied.'), feedback); }));
          });
          body.appendChild(feedback);
          return;
        }
      } else {
        state.textContent = toolCount ? tr('{count} 个发布已配置','{count} configured',{count:toolCount}) : tr('未开放直调','No direct tools');
        if (eligible.length) {
          eligible.forEach(function (p) {
            var tools = directToolScopes(p).map(function (tool) { return translatedScope('tool:' + tool); });
            var line = listLine(body, p.name, tools.length ? tools.join(' · ') : tr('未开放直调','No direct tools'));
            line.appendChild(listAction(tr('编辑权限','Edit permissions'), function () {
              var article = Array.from(publicationsHost.children).find(function (node) { return node.dataset.publicationId === p.id; });
              revealSetting(article && article.querySelector('[name="directSearch"]') || serviceSection);
            }));
          });
          body.appendChild(element('p','',tr('直调还需要给具体调用者授权。','Direct calls also require a grant for the caller.')));
          return;
        }
      }
      var hasPublications = publications.length > 0;
      var startNeeded = mode === 'mcp' && hasPublications;
      var help = startNeeded ? tr('发布服务启动后，此处显示每个 Bot 的 MCP 地址。','Start the publication service to see MCP endpoints.')
        : mode === 'tool' ? tr('先发布支持网页工具的 Bot，再为调用者授权。','Publish a Bot that supports web tools, then grant access to callers.')
        : tr('先发布一个 Bot 并启动服务，即可取得 MCP 地址。','Publish a Bot and start the service to get an MCP endpoint.');
      body.appendChild(element('p','',help));
      body.appendChild(listAction(startNeeded ? tr('查看服务设置','Service settings') : tr('查看发布设置','Publication settings'), function () {
        revealSetting(startNeeded || !botSelect || botSelect.disabled ? serviceSection : botSelect);
      }));
    });
  }

  async function refreshStatus() {
    if (pending) return;
    pending = true;
    refreshDirectory();
    clearTokenReceipt();
    showMessage(tr('正在读取服务状态…', 'Reading service status…'), 'pending');
    syncPort(); syncActions();
    try {
      var result = await readBridgeMethod('botServiceStatus')();
      if (!result || result.ok !== true) failFromResult(result || { code: 'BOT_SERVICE_STATUS_FAILED', message: '读取服务状态失败。' });
      takeSnapshot(result);
      if (snapshot.error) showMessage(formatStatusError(snapshot.error), 'error');
      else if (undeliveredGrant) {
        showUndeliveredGrant(undeliveredGrant);
        undeliveredGrant = '';
      } else showMessage('', 'idle');
    } catch (error) {
      renderCallingModes(null);
      showMessage(formatError(error), 'error');
    } finally {
      pending = false;
      syncPort(); syncActions();
      focusRequestedPublication();
    }
  }
  function showUndeliveredGrant(name) {
    showMessage(tr('调用者「{name}」已创建。令牌只在创建时显示，请撤销该调用者并重新创建。', 'Caller “{name}” was created. Its token is only shown when issued. Revoke the caller and create it again.', { name }), 'error');
  }

  async function runMutation(method, args, options) {
    options = options || {};
    if (pending) return;
    var originVersion = sectionVersion;
    var origin = root.document.activeElement;
    pending = true;
    showMessage(tr('正在保存…', 'Saving…'), 'pending');
    syncPort(); syncActions();
    var grantResult = null;
    var tokenToShow = '';
    var recoveryTarget = null;
    try {
      var result = await readBridgeMethod(method)(args);
      if (!result || result.ok !== true) failFromResult(result || { code: 'BOT_SERVICE_ACTION_FAILED', message: '服务操作失败。' });
      var next = result.status && statusShape(result.status) ? result.status : result;
      if (next !== result && typeof result.agUiEnabled === 'boolean' && typeof next.agUiEnabled !== 'boolean') {
        next = Object.assign({}, next, { agUiEnabled: result.agUiEnabled });
      }
      if (next !== result && typeof result.openAIChatEnabled === 'boolean' && typeof next.openAIChatEnabled !== 'boolean') {
        next = Object.assign({}, next, { openAIChatEnabled: result.openAIChatEnabled });
      }
      if (!statusShape(next)) failFromResult(next || { code: 'BOT_SERVICE_STATUS_INVALID', message: '服务状态格式无效。' });
      if (method === 'botServiceGrant') grantResult = result;
      if (method === 'botServiceConfigure' && args && Object.prototype.hasOwnProperty.call(args, 'port')) portDirty = false;
      if (method === 'botServicePublish') botSelect.value = '';
      if (options.clearDraft) resetDraft(options.clearDraft);
      if (options.clearConfirmation) confirmation = null;
      if (method === 'botServiceRevoke' || method === 'botServiceRemove' || method === 'botServiceStop') oneTimeBanner = null;
      var canChat = method === 'botServiceGrant' && !(Array.isArray(args?.directTools) && args.directTools.length) && args?.readOnly === false;
      var presentToken = originVersion === sectionVersion && isAppsVisible();
      if (method === 'botServiceGrant' && typeof result.token === 'string' && result.token && presentToken) {
        oneTimeBanner = {
          publicationId: args && args.publicationId ? String(args.publicationId) : '',
          grantId: result.grantId ? String(result.grantId) : '',
          name: args && args.name ? String(args.name) : '',
          token: result.token,
          copied: false,
          copiedSnippet: false,
          canChat: canChat
        };
      }
      takeSnapshot(next);
      if (method === 'botServiceGrant') {
        if (typeof result.token !== 'string' || !result.token) {
          showMessage(tr('调用者已创建，但未收到一次性令牌。请刷新并撤销该调用者后重试。', 'The caller was created, but its one-time token was not returned. Refresh and revoke that caller before retrying.'), 'error');
        } else if (!presentToken) {
          undeliveredGrant = args.name;
          showUndeliveredGrant(undeliveredGrant);
        } else {
          showMessage(tr('调用者已创建。请复制并安全保存令牌。', 'Caller created. Copy the token and store it securely.'), 'ok');
          tokenToShow = result.token;
        }
        result.token = '';
      } else if (method === 'botServiceRemove') {
        showMessage(tr('BOT 发布与相关调用者已移除。', 'The BOT publication and its callers were removed.'), 'ok');
      } else if (method === 'botServiceRevoke') {
        showMessage(tr('调用者已撤销。', 'Caller revoked.'), 'ok');
      } else if (method === 'botServicePublish') {
        showMessage(args && args.agentPolicy ? tr('Codex BOT 已按约束共享模式发布。', 'Codex BOT published in constrained share mode.') : tr('BOT 已发布。', 'BOT published.'), 'ok');
      } else if (method === 'botServiceCreateConstrainedCodexBot') {
        if (createCodexNameInput) createCodexNameInput.value = '';
        if (createCodexModelInput) createCodexModelInput.value = '';
        if (createCodexPersonaInput) createCodexPersonaInput.value = '';
        showMessage(tr('已创建并按约束共享模式发布 Codex BOT。', 'Created and published constrained shared Codex BOT.'), 'ok');
      } else if (method === 'botServiceSetAgentPolicy') {
        if (args && args.publicationId) delete agentPolicyDrafts[args.publicationId];
        showMessage(tr('约束共享策略已更新。', 'Constrained sharing policy updated.'), 'ok');
      } else if (method === 'botServiceStart') {
        showMessage(tr('本机服务已启动。', 'The local service started.'), 'ok');
      } else if (method === 'botServiceStop') {
        showMessage(tr('本机服务已停止。', 'The local service stopped.'), 'ok');
      } else if (method === 'botServiceSetAutoStart') {
        showMessage(args && args.publicationId ? tr('已绑定单发布自动启动。', 'Single-publication auto-start enabled.') : tr('自动启动偏好已清除。', 'Auto-start preference cleared.'), 'ok');
      } else if (method === 'botServiceSetWebPolicy') {
        showMessage(tr('网页工具策略已保存。', 'Web tools policy saved.'), 'ok');
      } else if (method === 'botServiceConfigure') {
        if (args && typeof args.agUiEnabled === 'boolean') {
          showMessage(args.agUiEnabled ? tr('AG-UI 观察接口已启用。', 'AG-UI observation is enabled.') : tr('AG-UI 观察接口已关闭。', 'AG-UI observation is disabled.'), 'ok');
        } else if (args && typeof args.openAIChatEnabled === 'boolean') {
          showMessage(args.openAIChatEnabled ? tr('OpenAI Chat 兼容接口已启用。', 'OpenAI Chat compatibility is enabled.') : tr('OpenAI Chat 兼容接口已关闭。', 'OpenAI Chat compatibility is disabled.'), 'ok');
        } else {
          showMessage(tr('服务端口已保存。', 'Service port saved.'), 'ok');
        }
      }
    } catch (error) {
      if (grantResult && grantResult.status && statusShape(grantResult.status)) takeSnapshot(grantResult.status);
      if (method === 'botServiceStart' && error.code === 'PUBLICATION_REQUIRED') {
        // Another surface can remove the last publication while Settings stays open.
        // Refresh the projection once. Only the user can request another start.
        clearTokenReceipt();
        confirmation = null;
        try {
          takeSnapshot(await readBridgeMethod('botServiceStatus')());
          if (!snapshot.running && !snapshot.publications?.length) {
            recoveryTarget = botSelect;
            showMessage(tr('发布已撤下。请重新选择要发布的 Bot。', 'The publication was removed. Select a Bot to publish.'), 'error');
          } else {
            recoveryTarget = byId(snapshot.running ? 'bot-service-stop' : 'bot-service-start');
            showMessage(tr('发布列表已更新，请核对服务状态。', 'Publications changed. Check the service status.'), 'idle');
          }
        } catch (refreshError) {
          loaded = false;
          snapshot = null;
          renderCallingModes(null);
          recoveryTarget = byId('bot-service-refresh');
          showMessage(tr('服务状态未更新，请刷新后再试。', 'Could not update service status. Refresh to try again.'), 'error');
        }
      } else showMessage(formatError(error), 'error');
    } finally {
      pending = false;
      render();
      if (tokenToShow) showToken(tokenToShow, args.publicationId, canChat);
      else if (recoveryTarget && originVersion === sectionVersion && isAppsVisible() &&
          (root.document.activeElement === root.document.body || root.document.activeElement === origin)) {
        recoveryTarget.focus();
      } else if ((origin?.id === 'bot-service-start' || origin?.id === 'bot-service-stop') &&
          isAppsVisible() && root.document.activeElement === root.document.body) {
        byId(snapshot?.running ? 'bot-service-stop' : 'bot-service-start').focus({ preventScroll:true });
      }
    }
  }
  async function copyText(value, message, targetStatus) {
    if (!value) return;
    try {
      if (root.navigator.clipboard && typeof root.navigator.clipboard.writeText === 'function') {
        await root.navigator.clipboard.writeText(value);
      } else {
        var field = element('textarea');
        field.value = value;
        field.setAttribute('readonly', '');
        field.style.position = 'fixed'; field.style.opacity = '0'; field.style.pointerEvents = 'none';
        root.document.body.appendChild(field); field.select();
        var copied = root.document.execCommand('copy');
        field.value = ''; field.remove();
        if (!copied) throw new Error('Clipboard access is unavailable');
      }
      if (targetStatus) targetStatus.textContent = message;
      else showMessage(message, 'ok');
      return true;
    } catch (error) {
      var text = tr('复制失败，请手动选择并复制。', 'Could not copy. Select and copy the value manually.');
      if (targetStatus) targetStatus.textContent = text;
      else showMessage(text, 'error');
      return false;
    }
  }
  function buildOpenAISnippet(publicationId, token) {
    var pub = findPublication(publicationId);
    var baseUrl = snapshot && typeof snapshot.url === 'string' && snapshot.url
      ? snapshot.url + '/v1'
      : 'http://127.0.0.1:' + String((snapshot && snapshot.port) || 4818) + '/v1';
    var modelId = publicationId || (pub && pub.id) || '<publicationId>';
    var botAlias = pub && pub.botId ? 'bot:' + pub.botId : '';
    return [
      tr('# Bot Studio · Bot-as-API (OpenAI 兼容接入配置)', '# Bot Studio · Bot-as-API (OpenAI compatible config)'),
      'Base URL: ' + baseUrl,
      'API Key: ' + token,
      'Model: ' + modelId + (botAlias ? ' (' + tr('或 ', 'or ') + botAlias + ')' : ''),
      '',
      'curl ' + baseUrl + '/chat/completions \\',
      '  -H "Authorization: Bearer ' + token + '" \\',
      '  -H "Content-Type: application/json" \\',
      '  -d \'{"model":"' + modelId + '","messages":[{"role":"user","content":"Hello"}]}\'',
      '',
      pub && pub.shareMode === 'constrained'
        ? tr('# 安全与隔离提示: 当前为约束共享版 Codex BOT，运行在独立隔离沙箱与空临时工作区中，使用指定 API 计费 Key，不暴露私人记忆、真实工程或本机订阅凭据。', '# Security & isolation: This constrained shared Codex BOT runs inside an isolated sandbox with an ephemeral empty workspace and explicit billing API key, without personal memories, real projects, or personal subscription credentials.')
        : tr('# 安全与转发提示: 仅本机 API BOT 对外可用（CLI/Codex BOT 与私人记忆、文件已隔离）；分享给另一台电脑的好友使用，请通过 Tailscale / Cloudflare Tunnel / 你的反向代理转发本机端口。', '# Security & forwarding: Only local API BOTs are exposed (CLI/Codex BOTs, private memories, and files stay isolated). To share with friends on another device, forward this local port through Tailscale, a tunnel, or your backend proxy.')
    ].join('\n');
  }
  function showToken(token, publicationId, canChat) {
    if (!tokenDialog || typeof tokenDialog.showModal !== 'function') {
      showMessage(tr('当前窗口不能安全显示令牌。请关闭本次结果并重试。', 'This window cannot safely display the token. Close this result and try again.'), 'error');
      return;
    }
    tokenInput.value = String(token);
    tokenStatus.textContent = '';
    var tokenCopyBtn = byId('bot-service-token-copy');
    if (tokenCopyBtn) tokenCopyBtn.textContent = tr('复制令牌', 'Copy token');
    var tokenOpenAiBtn = byId('bot-service-token-copy-openai');
    if (tokenOpenAiBtn) {
      tokenOpenAiBtn.hidden = !canChat;
      tokenOpenAiBtn.textContent = tr('复制 OpenAI 接入配置', 'Copy OpenAI config');
    }
    returnFocus = root.document.activeElement;
    returnFocusPublicationId = String(publicationId || '');
    try {
      tokenDialog.showModal();
      byId('bot-service-token-copy').focus();
    } catch (_) {
      clearToken();
      showMessage(tr('无法打开令牌窗口。请刷新状态后重试。', 'Could not open the token dialog. Refresh the status and try again.'), 'error');
    }
  }
  function clearToken() {
    if (tokenInput) tokenInput.value = '';
    if (tokenStatus) tokenStatus.textContent = '';
  }
  function clearTokenReceipt() {
    var hadToken = !!(oneTimeBanner || tokenInput?.value);
    clearToken();
    oneTimeBanner = null;
    publicationsHost.querySelector('.bot-service-token-banner')?.remove();
    if (hadToken && statusMessage.dataset.state === 'ok') showMessage(tr('调用者已创建。', 'Caller created.'), 'ok');
  }
  function closeToken() {
    clearTokenReceipt();
    if (tokenDialog && tokenDialog.open) tokenDialog.close();
  }
  function afterTokenDialogClose() {
    clearTokenReceipt();
    var focus = returnFocus;
    var publicationId = returnFocusPublicationId;
    returnFocus = null;
    returnFocusPublicationId = '';
    if (!isAppsVisible()) return;
    if (publicationId && publicationsHost) {
      var candidates = publicationsHost.querySelectorAll('form[data-action="grant"][data-publication-id] button[type="submit"]');
      var candidate = Array.from(candidates).find(function (button) {
        return button.form && button.form.getAttribute('data-publication-id') === publicationId && !button.disabled;
      });
      if (candidate) {
        try { candidate.focus({ preventScroll: true }); } catch (_) { candidate.focus(); }
        return;
      }
    }
    if (focus && focus !== root.document.body && focus !== root.document.documentElement && focus.isConnected && !focus.disabled) {
      try { focus.focus({ preventScroll: true }); } catch (_) { focus.focus(); }
      return;
    }
    var fallback = byId('bot-service-refresh');
    if (fallback && !fallback.disabled) fallback.focus();
  }
  function armConfirmation(action, publicationId, grantId) {
    confirmation = { action: action, publicationId: publicationId, grantId: grantId || '' };
    renderPublications();
    focusConfirmationAction('cancel-confirm', confirmation);
  }
  function focusConfirmationAction(action, selection) {
    if (!selection) return;
    var button = Array.from(publicationsHost.querySelectorAll('button[data-action]')).find(function (item) {
      return item.dataset.action === action && item.dataset.publicationId === selection.publicationId &&
        (item.dataset.grantId || '') === selection.grantId && !item.disabled;
    });
    if (button) button.focus({ preventScroll:true });
  }
  function onPublicationClick(event) {
    var button = event.target.closest('button[data-action]');
    if (!button || pending) return;
    var action = button.getAttribute('data-action');
    var publicationId = button.getAttribute('data-publication-id') || '';
    var grantId = button.getAttribute('data-grant-id') || '';
    if (action === 'arm-remove') { armConfirmation('remove', publicationId); return; }
    if (action === 'arm-revoke') { armConfirmation('revoke', publicationId, grantId); return; }
    if (action === 'cancel-confirm') {
      var selected = confirmation;
      confirmation = null;
      renderPublications();
      if (selected) focusConfirmationAction('arm-' + selected.action, selected);
      return;
    }
    if (action === 'copy-token-banner') {
      if (oneTimeBanner && oneTimeBanner.token) {
        copyText(oneTimeBanner.token, tr('密钥已复制。', 'Key copied.')).then(function (ok) {
          if (ok && oneTimeBanner) {
            oneTimeBanner.copied = true;
            button.textContent = tr('✓ 已复制', '✓ Copied');
          }
        });
      }
      return;
    }
    if (action === 'copy-openai-snippet-banner') {
      if (oneTimeBanner && oneTimeBanner.token) {
        copyText(buildOpenAISnippet(oneTimeBanner.publicationId || publicationId, oneTimeBanner.token), tr('OpenAI 接入配置已复制。', 'OpenAI config copied.')).then(function (ok) {
          if (ok && oneTimeBanner) {
            oneTimeBanner.copiedSnippet = true;
            button.textContent = tr('✓ 已复制接入配置', '✓ Copied OpenAI config');
          }
        });
      }
      return;
    }
    if (action === 'dismiss-token-banner') { oneTimeBanner = null; renderPublications(); return; }
    if (action === 'set-auto-start') { runMutation('botServiceSetAutoStart', { publicationId: publicationId }); return; }
    if (action === 'clear-auto-start') { runMutation('botServiceSetAutoStart', { publicationId: null }); return; }
    if (action === 'remove') { runMutation('botServiceRemove', { publicationId: publicationId }, { clearConfirmation: true }); return; }
    if (action === 'revoke') { runMutation('botServiceRevoke', { grantId: grantId }, { clearConfirmation: true }); return; }
  }
  function onWebPolicySubmit(form) {
    if (!form.reportValidity()) return;
    var publicationId = form.getAttribute('data-publication-id');
    var pub = findPublication(publicationId);
    var expectedRevision = pub && pub.webPolicy && Number.isInteger(pub.webPolicy.revision) ? pub.webPolicy.revision : 0;
    var modelTools = [];
    var directTools = [];
    var mSearch = form.elements.namedItem('modelSearch');
    var mRead = form.elements.namedItem('modelRead');
    var dSearch = form.elements.namedItem('directSearch');
    var dRead = form.elements.namedItem('directRead');
    if (mSearch && mSearch.checked) modelTools.push('web_search');
    if (mRead && mRead.checked) modelTools.push('web_read');
    if (dSearch && dSearch.checked) directTools.push('web_search');
    if (dRead && dRead.checked) directTools.push('web_read');
    var profileInput = form.elements.namedItem('profileId');
    var rawProfile = profileInput ? String(profileInput.value || '').trim() : '';
    var profileId = (modelTools.length || directTools.length) ? (rawProfile || null) : null;
    runMutation('botServiceSetWebPolicy', {
      publicationId: publicationId,
      expectedRevision: expectedRevision,
      modelTools: modelTools,
      directTools: directTools,
      profileId: profileId
    });
  }
  function readPolicyInputs(form) {
    var billingEl = form.elements.namedItem('billingProfileId');
    var backendEl = form.elements.namedItem('sandboxBackend');
    var modeEl = form.elements.namedItem('sandboxMode');
    var timeoutEl = form.elements.namedItem('maxTurnTimeoutSec');
    var concurrentEl = form.elements.namedItem('maxConcurrent');
    var billingProfileId = billingEl ? String(billingEl.value || '').trim() : '';
    var sandboxBackend = backendEl ? String(backendEl.value || 'auto').trim() : 'auto';
    var sandboxMode = modeEl ? String(modeEl.value || 'read-only').trim() : 'read-only';
    var maxTurnTimeoutSec = timeoutEl ? Number(timeoutEl.value) : 180;
    var maxConcurrent = concurrentEl ? Number(concurrentEl.value) : 2;
    if (!billingProfileId) {
      showMessage(tr('请选择用于对外计费的 API 配置。', 'Select a billing API profile first.'), 'error');
      return null;
    }
    if (!Number.isInteger(maxTurnTimeoutSec) || maxTurnTimeoutSec < 15 || maxTurnTimeoutSec > 600) {
      showMessage(tr('单轮超时必须是 15–600 秒之间的整数。', 'Timeout must be an integer between 15 and 600 seconds.'), 'error');
      return null;
    }
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
      showMessage(tr('最大并发必须是 1–8 之间的整数。', 'Concurrency limit must be an integer between 1 and 8.'), 'error');
      return null;
    }
    return {
      mode: 'constrained',
      billingProfileId: billingProfileId,
      sandboxBackend: sandboxBackend || 'auto',
      sandboxMode: sandboxMode === 'workspace-write' ? 'workspace-write' : 'read-only',
      maxTurnTimeoutSec: maxTurnTimeoutSec,
      maxConcurrent: maxConcurrent
    };
  }
  function onAgentPolicySubmit(form) {
    if (!form.reportValidity()) return;
    var publicationId = form.getAttribute('data-publication-id');
    var agentPolicy = readPolicyInputs(form);
    if (!agentPolicy) return;
    runMutation('botServiceSetAgentPolicy', { publicationId: publicationId, agentPolicy: agentPolicy });
  }
  function onPublishCodexSubmit(event) {
    if (event.target !== byId('bot-service-publish-codex-form')) return;
    event.preventDefault();
    var form = event.target;
    if (!form.reportValidity()) return;
    var botId = codexBotSelect ? String(codexBotSelect.value || '').trim() : '';
    if (!botId) {
      showMessage(tr('请选择要按约束共享模式发布的 Codex BOT。', 'Select a Codex BOT to publish.'), 'error');
      return;
    }
    var agentPolicy = readPolicyInputs(form);
    if (!agentPolicy) return;
    runMutation('botServicePublish', { botId: botId, agentPolicy: agentPolicy });
  }
  function onCreateCodexSubmit(event) {
    if (event.target !== byId('bot-service-create-codex-form')) return;
    event.preventDefault();
    var form = event.target;
    if (!form.reportValidity()) return;
    var name = createCodexNameInput ? String(createCodexNameInput.value || '').trim() : '';
    if (!name) {
      showMessage(tr('请输入约束共享版 Codex BOT 名称。', 'Enter a name for the constrained Codex BOT.'), 'error');
      return;
    }
    var model = createCodexModelInput ? String(createCodexModelInput.value || '').trim() : '';
    var persona = createCodexPersonaInput ? String(createCodexPersonaInput.value || '').trim() : '';
    var agentPolicy = readPolicyInputs(form);
    if (!agentPolicy) return;
    runMutation('botServiceCreateConstrainedCodexBot', {
      name: name,
      ...(model ? { model: model } : {}),
      ...(persona ? { persona: persona } : {}),
      agentPolicy: agentPolicy
    });
  }
  function onGrantSubmit(event) {
    var policyForm = event.target.closest('form[data-action="web-policy"]');
    if (policyForm) {
      event.preventDefault();
      onWebPolicySubmit(policyForm);
      return;
    }
    var agentPolicyForm = event.target.closest('form[data-action="agent-policy"]');
    if (agentPolicyForm) {
      event.preventDefault();
      onAgentPolicySubmit(agentPolicyForm);
      return;
    }
    var form = event.target.closest('form[data-action="grant"]');
    if (!form) return;
    event.preventDefault();
    saveDraft(form);
    var pubId = form.getAttribute('data-publication-id');
    var nameInput = form.elements.namedItem('name');
    var rateInput = form.elements.namedItem('requestsPerMinute');
    var expiryInput = form.elements.namedItem('expiresInDays');
    var nameErr = byId('bot-service-err-name-' + pubId);
    var rateErr = byId('bot-service-err-rate-' + pubId);
    var name = String(nameInput.value || '').trim();
    var nameValid = Boolean(name && name.length <= 80);
    setFieldError(nameInput, nameErr, nameValid, tr('请输入调用者名称。', 'Enter a caller name.'));
    var rate = Number(rateInput.value);
    var rateValid = Number.isInteger(rate) && rate >= 10 && rate <= 600;
    setFieldError(rateInput, rateErr, rateValid, tr('配额需为 10–600 的整数。', 'Enter an integer 10–600.'));
    if (!nameValid || !rateValid || !form.reportValidity()) {
      if (!rateValid) showMessage(tr('配额必须在每分钟 10–600 次之间。', 'Quota must be between 10 and 600 requests per minute.'), 'error');
      return;
    }
    var publicationId = pubId;
    var expiryRaw = expiryInput ? String(expiryInput.value || '').trim() : '';
    var expiresInDays = expiryRaw ? Number(expiryRaw) : null;
    var dailyInput = form.elements.namedItem('dailyRequestLimit');
    var dailyRaw = dailyInput ? String(dailyInput.value || '').trim() : '';
    var dailyRequestLimit = dailyRaw ? Number(dailyRaw) : null;
    var directTools = [];
    var dSearch = form.elements.namedItem('directWebSearch');
    var dRead = form.elements.namedItem('directWebRead');
    if (dSearch && dSearch.checked) directTools.push('web_search');
    if (dRead && dRead.checked) directTools.push('web_read');
    if (directTools.length > 0) {
      runMutation('botServiceGrant', {
        publicationId: publicationId, name: name,
        requestsPerMinute: rate,
        directTools: directTools,
        ...(expiresInDays ? { expiresInDays: expiresInDays } : {}),
        ...(dailyRequestLimit ? { dailyRequestLimit: dailyRequestLimit } : {})
      }, { clearDraft: publicationId });
      return;
    }
    runMutation('botServiceGrant', {
      publicationId: publicationId, name: name,
      readOnly: form.elements.namedItem('readOnly').checked,
      requestsPerMinute: rate,
      ...(expiresInDays ? { expiresInDays: expiresInDays } : {}),
      ...(dailyRequestLimit ? { dailyRequestLimit: dailyRequestLimit } : {})
    }, { clearDraft: publicationId });
  }
  function onPublishSubmit(event) {
    if (event.target !== byId('bot-service-publish-form')) return;
    event.preventDefault();
    var botId = botSelect.value;
    if (!botId) {
      showMessage(tr('请选择一个可发布的 BOT。', 'Select an available BOT to publish.'), 'error');
      return;
    }
    runMutation('botServicePublish', { botId: botId });
  }
  function onTokenDialogClose() {
    afterTokenDialogClose();
  }
  function syncStaticButtons() {
    renderServiceState();
    setDisabledState(byId('bot-service-refresh'), false);
    setDisabledState(byId('bot-service-stop'), !loaded || !snapshot || !snapshot.running);
    setDisabledState(publishButton, true);
    setDisabledState(publishCodexButton, true);
    setDisabledState(createCodexButton, true);
    setDisabledState(byId('bot-service-copy-base'), true);
    renderAgUiSetting();
    renderOpenAIChatSetting();
    renderAutoStartSetting();
    syncPort();
    renderMetrics();
    renderConstrainedShareControls();
    syncActions();
  }
  function init() {
    panel = byId('set-panel-apps');
    settingsMask = byId('set-mask');
    serviceSection = byId('bot-service-settings');
    if (!panel || !serviceSection) return;
    statusMessage = byId('bot-service-message');
    serviceStateLabel = byId('bot-service-state');
    portInput = byId('bot-service-port');
    agUiEnabledInput = byId('bot-service-agui-enabled');
    openAIChatEnabledInput = byId('bot-service-openai-enabled');
    autoStartStatusEl = byId('bot-service-autostart-status');
    autoStartClearBtn = byId('bot-service-autostart-clear');
    botSelect = byId('bot-service-bot-select');
    publishButton = byId('bot-service-publish-button');
    codexBotSelect = byId('bot-service-codex-bot-select');
    codexBillingSelect = byId('bot-service-codex-billing-select');
    codexBackendSelect = byId('bot-service-codex-backend-select');
    codexModeSelect = byId('bot-service-codex-mode-select');
    codexTimeoutInput = byId('bot-service-codex-timeout');
    codexConcurrentInput = byId('bot-service-codex-concurrent');
    publishCodexButton = byId('bot-service-publish-codex-button');
    createCodexNameInput = byId('bot-service-create-codex-name');
    createCodexModelInput = byId('bot-service-create-codex-model');
    createCodexPersonaInput = byId('bot-service-create-codex-persona');
    createCodexBillingSelect = byId('bot-service-create-codex-billing');
    createCodexBackendSelect = byId('bot-service-create-codex-backend');
    createCodexModeSelect = byId('bot-service-create-codex-mode');
    createCodexTimeoutInput = byId('bot-service-create-codex-timeout');
    createCodexConcurrentInput = byId('bot-service-create-codex-concurrent');
    createCodexButton = byId('bot-service-create-codex-button');
    sandboxSummaryEl = byId('bot-service-sandbox-summary');
    publicationsHost = byId('bot-service-publications');
    emptyPublications = byId('bot-service-publications-empty');
    tokenDialog = byId('bot-service-token-dialog');
    tokenInput = byId('bot-service-token-value');
    tokenStatus = byId('bot-service-token-status');

    mountScenarios();
    setupConnectionPane();
    byId('bot-service-refresh').addEventListener('click', refreshStatus);
    var modeRefresh = byId('bot-as-refresh'), modeFilter = byId('bot-as-filter');
    if (modeRefresh) modeRefresh.addEventListener('click', refreshStatus);
    if (modeFilter) modeFilter.addEventListener('input', renderDirectory);
    var moreButton=byId('bot-as-more'),subagent=byId('bot-as-subagent');
    function expandDirectory(expand,focus){
      directoryExpanded=expand;
      modeFilter.value='';
      modeFilter.hidden=!expand;
      moreButton.textContent=expand?tr('收起','Show less'):tr('更多','More');
      moreButton.setAttribute('aria-expanded',String(expand));
      byId('bot-as-subagent-content').replaceChildren();
      if(focus)(expand?modeFilter:moreButton).focus();
      refreshDirectory();
    }
    moreButton?.addEventListener('click',function(){expandDirectory(!directoryExpanded,true);});
    subagent?.addEventListener('toggle',function(){
      if(!subagent.open && directoryExpanded)expandDirectory(false,false);
    });
    byId('bot-as-subagent-content')?.closest('.bot-as-detail')?.addEventListener('keydown',function(event){
      if(event.key!=='Escape' || event.defaultPrevented || event.isComposing || event.keyCode===229 ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !directoryExpanded)return;
      event.preventDefault();event.stopPropagation();
      if(modeFilter.value){modeFilter.value='';renderDirectory();modeFilter.focus();}
      else expandDirectory(false,true);
    });
    byId('bot-service-configure').addEventListener('click', function () {
      if (!portInput.checkValidity() || !Number.isInteger(Number(portInput.value))) {
        showMessage(tr('端口必须是 1024–65535 的整数。', 'Port must be an integer from 1024 to 65535.'), 'error');
        portInput.reportValidity(); return;
      }
      runMutation('botServiceConfigure', { port: Number(portInput.value) });
    });
    agUiEnabledInput.addEventListener('change', function () {
      if (pending || !loaded || !snapshot || snapshot.running) {
        renderAgUiSetting(); syncActions();
        return;
      }
      runMutation('botServiceConfigure', { agUiEnabled: agUiEnabledInput.checked });
    });
    if (openAIChatEnabledInput) {
      openAIChatEnabledInput.addEventListener('change', function () {
        if (pending || !loaded || !snapshot || snapshot.running) {
          renderOpenAIChatSetting(); syncActions();
          return;
        }
        runMutation('botServiceConfigure', { openAIChatEnabled: openAIChatEnabledInput.checked });
      });
    }
    if (autoStartClearBtn) {
      autoStartClearBtn.addEventListener('click', function () {
        if (pending || !loaded) return;
        runMutation('botServiceSetAutoStart', { publicationId: null });
      });
    }
    byId('bot-service-start').addEventListener('click', function () { runMutation('botServiceStart'); });
    byId('bot-service-stop').addEventListener('click', function () { runMutation('botServiceStop'); });
    byId('bot-service-copy-base').addEventListener('click', function () {
      copyText(snapshot && snapshot.url, tr('服务地址已复制。', 'Service address copied.'));
    });
    portInput.addEventListener('input', function () {
      portDirty = !snapshot || portInput.value !== String(snapshot.port);
      syncPort(); syncActions();
    });
    botSelect.addEventListener('change', function () { renderBots(); syncActions(); });
    byId('bot-service-publish-form').addEventListener('submit', onPublishSubmit);
    [codexBotSelect, codexBillingSelect, codexBackendSelect, createCodexBillingSelect, createCodexBackendSelect].forEach(function (sel) {
      if (sel) sel.addEventListener('change', function () { renderConstrainedShareControls(); syncActions(); });
    });
    var publishCodexForm = byId('bot-service-publish-codex-form');
    if (publishCodexForm) publishCodexForm.addEventListener('submit', onPublishCodexSubmit);
    var createCodexForm = byId('bot-service-create-codex-form');
    if (createCodexForm) createCodexForm.addEventListener('submit', onCreateCodexSubmit);
    publicationsHost.addEventListener('click', onPublicationClick);
    publicationsHost.addEventListener('input', function (event) {
      var target = event.target;
      var form = target.closest('.bot-service-grant-form');
      if (form) {
        saveDraft(form);
        if (target.name === 'name') {
          var pubId = form.getAttribute('data-publication-id');
          setFieldError(target, byId('bot-service-err-name-' + pubId), Boolean(String(target.value || '').trim()), tr('请输入调用者名称。', 'Enter a caller name.'));
        } else if (target.name === 'requestsPerMinute') {
          var pubId2 = form.getAttribute('data-publication-id');
          var val = Number(target.value);
          setFieldError(target, byId('bot-service-err-rate-' + pubId2), Number.isInteger(val) && val >= 10 && val <= 600, tr('配额需为 10–600 的整数。', 'Enter an integer 10–600.'));
        }
      }
    });
    publicationsHost.addEventListener('change', function (event) { saveDraft(event.target.closest('.bot-service-grant-form')); });
    publicationsHost.addEventListener('submit', onGrantSubmit);
    byId('bot-service-token-copy').addEventListener('click', function () {
      var btn = byId('bot-service-token-copy');
      copyText(tokenInput.value, tr('令牌已复制。', 'Token copied.'), tokenStatus).then(function (ok) {
        if (ok && btn) {
          btn.textContent = tr('✓ 已复制', '✓ Copied');
        }
      });
    });
    var tokenOpenAiBtn = byId('bot-service-token-copy-openai');
    if (tokenOpenAiBtn) {
      tokenOpenAiBtn.addEventListener('click', function () {
        if (!tokenInput.value) return;
        copyText(buildOpenAISnippet(returnFocusPublicationId, tokenInput.value), tr('OpenAI 接入配置已复制。', 'OpenAI config copied.'), tokenStatus).then(function (ok) {
          if (ok) tokenOpenAiBtn.textContent = tr('✓ 已复制接入配置', '✓ Copied OpenAI config');
        });
      });
    }
    byId('bot-service-token-close').addEventListener('click', closeToken);
    tokenDialog.addEventListener('close', onTokenDialogClose);
    tokenDialog.addEventListener('cancel', clearTokenReceipt);
    syncStaticButtons();

    var wasVisible = isAppsVisible();
    if (typeof root.MutationObserver === 'function') {
      var observer = new root.MutationObserver(function () {
        var visible = isAppsVisible();
        if (wasVisible && !visible) {
          directoryExpanded = false;
          if (modeFilter) modeFilter.value = '';
          sectionVersion++;
          requestedBotId = '';
          closeToken();
        }
        if (!wasVisible && visible) refreshStatus();
        wasVisible = visible;
      });
      observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
      observer.observe(serviceSection, { attributes: true, attributeFilter: ['hidden'] });
      if (settingsMask) observer.observe(settingsMask, { attributes: true, attributeFilter: ['class', 'hidden'] });
    }
    if (wasVisible) refreshStatus();
    else syncStaticButtons();
  }

  function start() {
    Promise.resolve(root.OpenBotI18n && root.OpenBotI18n.ready).then(init);
  }
  root.OpenBotBotService = Object.freeze({ focusPublication, focusScenario, showSkinPreview });
  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})(window);
