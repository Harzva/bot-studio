/* global grokbot */
(function(){
  'use strict';

  var state = {
    bridge: null,
    onState: null,
    onOpenBot: null,
    onClose: null,
    esc: null,
    root: null,
    bound: false,
    initialized: false,
    open: false,
    busy: false,
    requestId: 0,
    snapshot: null,
    drafts: Object.create(null),
    focusBefore: null
  };

  function query(selector, context){
    return (context || document).querySelector(selector);
  }

  function queryAll(selector, context){
    return Array.prototype.slice.call((context || document).querySelectorAll(selector));
  }

  function own(object, key){
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function escapeHtml(value){
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function text(value, fallback){
    if (value == null || value === '') return fallback || '';
    return String(value);
  }

  function list(value){
    if (!Array.isArray(value)) return [];
    return value.map(function(item){ return text(item).trim(); }).filter(Boolean);
  }

  function finiteNumber(value){
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && isFinite(Number(value))) return Number(value);
    return null;
  }

  function formatDate(value){
    if (value == null || value === '') return '';
    var date = new Date(value);
    if (!isNaN(date.getTime())) {
      try { return date.toLocaleString('zh-CN', { hour12:false }); } catch (_) { return date.toISOString(); }
    }
    return String(value);
  }

  function formatPercent(value){
    var number = finiteNumber(value);
    if (number == null) return '未知';
    return Math.max(0, Math.min(100, number)) + '%';
  }

  function normalizedStatus(value){
    return String(value == null ? '' : value).trim().toLowerCase();
  }

  function errorFrom(value, fallback){
    if (value instanceof Error) return value;
    var message = value && value.message ? value.message : (fallback || '智能体工作空间暂时不可用');
    var error = new Error(String(message));
    if (value && value.code) error.code = value.code;
    return error;
  }

  function callBridge(method, payload){
    var bridge = state.bridge || window.grokbot;
    if (!bridge || typeof bridge[method] !== 'function') {
      var unavailable = new Error('桌面版尚未提供 ' + method + ' 接口');
      unavailable.code = 'MISSING_BRIDGE_METHOD';
      return Promise.reject(unavailable);
    }
    try {
      return Promise.resolve(bridge[method](payload || {})).then(function(result){
        if (!result || result.ok === false) {
          var rejected = errorFrom(result, '智能体工作空间请求未完成');
          if (result && result.code) rejected.code = result.code;
          throw rejected;
        }
        return result;
      });
    } catch (error) {
      return Promise.reject(errorFrom(error));
    }
  }

  function notifyParent(snapshot){
    if (typeof state.onState !== 'function') return;
    try { state.onState(snapshot); } catch (error) { console.warn('[agent-workspace] onState failed', error); }
  }

  function setStatus(message, tone){
    var status = query('#aw-status', state.root);
    if (!status) return;
    status.textContent = message || '';
    if (tone) status.setAttribute('data-tone', tone); else status.removeAttribute('data-tone');
  }

  function setBusy(busy){
    state.busy = !!busy;
    if (!state.root) return;
    if (state.busy) state.root.setAttribute('aria-busy', 'true');
    else state.root.removeAttribute('aria-busy');

    var onboard = query('#aw-onboard', state.root);
    var refresh = query('#aw-refresh', state.root);
    if (onboard) onboard.disabled = state.busy || onboard.getAttribute('data-no-agents') === 'true';
    if (refresh) refresh.disabled = state.busy;

    queryAll('button:not([data-aw-close]), select, textarea', state.root).forEach(function(control){
      if (control === onboard || control === refresh) return;
      if (state.busy) {
        // Requests can overlap (for example a refresh followed immediately by
        // closing and reopening the dialog). Preserve the original disabled
        // state only once; overwriting it on every setBusy(true) call would
        // turn a temporarily disabled control into a permanently disabled one.
        if (!control.hasAttribute('data-aw-busy-disabled')) {
          control.setAttribute('data-aw-busy-disabled', control.disabled ? 'true' : 'false');
        }
        control.disabled = true;
      } else {
        var previous = control.getAttribute('data-aw-busy-disabled');
        if (previous != null) {
          control.disabled = previous === 'true';
          control.removeAttribute('data-aw-busy-disabled');
        }
      }
    });
  }

  function setLoading(loading){
    var loadingNode = query('#aw-loading', state.root);
    if (loadingNode) loadingNode.hidden = !loading;
    if (loading && !state.snapshot) {
      var empty = query('#aw-empty', state.root);
      var listNode = query('#aw-agent-list', state.root);
      var missing = query('#aw-missing', state.root);
      if (empty) empty.hidden = true;
      if (listNode) listNode.hidden = true;
      if (missing) missing.hidden = true;
    }
  }

  function setError(error){
    var errorNode = query('#aw-error', state.root);
    var messageNode = query('#aw-error-message', state.root);
    if (!errorNode) return;
    var message = error && error.message ? error.message : '请稍后重试';
    if (messageNode) messageNode.textContent = message;
    errorNode.hidden = false;
    setLoading(false);
    if (!state.snapshot) {
      var empty = query('#aw-empty', state.root);
      var listNode = query('#aw-agent-list', state.root);
      var missing = query('#aw-missing', state.root);
      if (empty) empty.hidden = true;
      if (listNode) listNode.hidden = true;
      if (missing) missing.hidden = true;
    }
  }

  function clearError(){
    var errorNode = query('#aw-error', state.root);
    if (errorNode) errorNode.hidden = true;
  }

  function agentFor(bot, agents){
    var id = bot && bot.agentId != null ? String(bot.agentId) : '';
    return agents.filter(function(agent){ return agent && String(agent.id) === id; })[0] || null;
  }

  function isInstalled(bot, agent){
    if (!bot || bot.installed !== true) return false;
    if (agent && agent.installed === false) return false;
    return true;
  }

  function draftFor(bot){
    var id = bot && bot.id != null ? String(bot.id) : '';
    var canonical = {
      model: bot && bot.model != null ? String(bot.model) : '',
      reasoningEffort: bot && bot.reasoningEffort != null ? String(bot.reasoningEffort) : '',
      specialties: list(bot && bot.specialties)
    };
    var existing = id ? state.drafts[id] : null;
    if (!existing) {
      return { model:canonical.model, reasoningEffort:canonical.reasoningEffort,
        specialties:canonical.specialties.slice(), baseline:canonical,
        dirty:{ model:false, reasoningEffort:false, specialties:false } };
    }
    // A refresh may replace the authoritative value while the user is editing
    // another field. Adopt every clean field from the new snapshot and retain
    // only the values that are genuinely unsaved.
    existing.baseline = existing.baseline || {};
    existing.dirty = existing.dirty || {};
    ['model', 'reasoningEffort', 'specialties'].forEach(function(field){
      var matchesCanonical = field === 'specialties' ? sameList(existing[field], canonical[field]) : String(existing[field] == null ? '' : existing[field]) === canonical[field];
      if (existing.dirty[field] === true && matchesCanonical) {
        existing.dirty[field] = false;
      }
      if (existing.dirty[field] !== true) {
        existing[field] = field === 'specialties' ? canonical[field].slice() : canonical[field];
        existing.baseline[field] = field === 'specialties' ? canonical[field].slice() : canonical[field];
        existing.dirty[field] = false;
      }
    });
    if (!existing.dirty.model && !existing.dirty.reasoningEffort && !existing.dirty.specialties) {
      delete state.drafts[id];
      return { model:canonical.model, reasoningEffort:canonical.reasoningEffort,
        specialties:canonical.specialties.slice(), baseline:canonical,
        dirty:{ model:false, reasoningEffort:false, specialties:false } };
    }
    return existing;
  }

  function sameList(left, right){
    left = list(left); right = list(right);
    if (left.length !== right.length) return false;
    for (var index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false;
    return true;
  }

  function setDraftField(draft, field, value){
    var next = field === 'specialties' ? list(value) : String(value == null ? '' : value);
    var baseline = draft.baseline && draft.baseline[field];
    var equal = field === 'specialties' ? sameList(next, baseline) : next === String(baseline == null ? '' : baseline);
    draft[field] = next;
    draft.dirty = draft.dirty || {};
    draft.dirty[field] = !equal;
    if (!draft.dirty.model && !draft.dirty.reasoningEffort && !draft.dirty.specialties) return false;
    return true;
  }

  function modelStatusLabel(status){
    var normalized = normalizedStatus(status);
    if (normalized === 'live' || normalized === 'available' || normalized === 'ok') return '模型信息已读取';
    if (normalized === 'unavailable' || normalized === 'unsupported' || normalized === 'none') return '该智能体未提供模型切换';
    if (normalized === 'stale') return '模型信息已过期';
    return '模型信息未知';
  }

  function modelList(bot){
    if (!bot || normalizedStatus(bot.modelStatus) !== 'live' || !Array.isArray(bot.models)) return [];
    return bot.models.filter(function(model){ return model && model.id != null; });
  }

  function findModel(bot, modelId){
    var models = modelList(bot);
    for (var index = 0; index < models.length; index += 1) {
      if (String(models[index].id) === String(modelId || '')) return models[index];
    }
    return null;
  }

  function renderModelOptions(bot, draft){
    var models = modelList(bot);
    var current = draft.model || '';
    if (!models.length) {
      if (current) return '<option value="' + escapeHtml(current) + '" selected>当前配置：' + escapeHtml(current) + '</option>';
      return '<option value="">' + escapeHtml(modelStatusLabel(bot && bot.modelStatus)) + '</option>';
    }
    var options = ['<option value="">使用智能体默认模型</option>'];
    var found = false;
    models.forEach(function(model){
      var id = String(model.id);
      var selected = id === current;
      if (selected) found = true;
      options.push('<option value="' + escapeHtml(id) + '"' + (selected ? ' selected' : '') + '>' + escapeHtml(text(model.name, id)) + '</option>');
    });
    if (current && !found) {
      options.push('<option value="' + escapeHtml(current) + '" selected>当前返回值：' + escapeHtml(current) + '</option>');
    }
    return options.join('');
  }

  function renderReasoningOptions(bot, draft){
    var model = findModel(bot, draft.model);
    var efforts = model && Array.isArray(model.reasoningEfforts) ? list(model.reasoningEfforts) : [];
    var current = draft.reasoningEffort || '';
    if (!efforts.length) {
      if (current) return '<option value="' + escapeHtml(current) + '" selected>当前返回值：' + escapeHtml(current) + '</option>';
      return '<option value="">' + (model ? '该模型未返回思考强度选项' : '请选择模型后查看') + '</option>';
    }
    var options = ['<option value="">使用智能体默认强度</option>'];
    var found = false;
    efforts.forEach(function(effort){
      var selected = effort === current;
      if (selected) found = true;
      options.push('<option value="' + escapeHtml(effort) + '"' + (selected ? ' selected' : '') + '>' + escapeHtml(effort) + '</option>');
    });
    if (current && !found) options.push('<option value="' + escapeHtml(current) + '" selected>当前返回值：' + escapeHtml(current) + '</option>');
    return options.join('');
  }

  function quotaInfo(bot){
    var summary = bot && bot.quotaSummary && typeof bot.quotaSummary === 'object' ? bot.quotaSummary : {};
    var quota = bot && bot.quota && typeof bot.quota === 'object' ? bot.quota : {};
    var rawState = summary.state || quota.status || 'unknown';
    var status = normalizedStatus(rawState) || 'unknown';
    var labels = {
      available:'额度可用', ok:'额度可用', healthy:'额度可用',
      low:'额度偏低', limited:'额度受限',
      exhausted:'额度已耗尽', depleted:'额度已耗尽',
      stale:'额度信息已过期', unavailable:'额度不可用', unknown:'额度未知'
    };
    var tone = status === 'available' || status === 'ok' || status === 'healthy' ? 'ok' : (status === 'low' || status === 'limited' || status === 'stale' ? 'warn' : (status === 'exhausted' || status === 'depleted' || status === 'unavailable' ? 'error' : ''));
    var remaining = summary.remainingPercent;
    if (remaining == null && quota.remainingPercent != null) remaining = quota.remainingPercent;
    var resetAt = summary.resetAt || quota.resetAt || '';
    var source = quota.source || summary.source || '';
    var observedAt = quota.observedAt || summary.observedAt || '';
    var buckets = Array.isArray(quota.buckets) ? quota.buckets : [];
    if (!buckets.length && quota.buckets && typeof quota.buckets === 'object') {
      Object.keys(quota.buckets).forEach(function(key){
        var item = quota.buckets[key];
        if (item && typeof item === 'object') buckets.push(Object.assign({ name:key }, item));
        else buckets.push({ name:key, remainingPercent:item });
      });
    }
    var rawRestrictions = Array.isArray(quota.restrictions) ? quota.restrictions : (Array.isArray(summary.restrictions) ? summary.restrictions : []);
    var restrictions = rawRestrictions.map(function(item){
      if (item && typeof item === 'object') {
        var label = [item.type, item.limitId || item.id, item.message].filter(Boolean).join(' · ');
        return label || JSON.stringify(item);
      }
      return text(item);
    }).filter(Boolean);
    return {
      label: labels[status] || text(rawState, '额度未知'),
      tone: tone,
      remaining: formatPercent(remaining),
      resetAt: formatDate(resetAt),
      source: text(source),
      observedAt: formatDate(observedAt),
      buckets: buckets,
      restrictions: restrictions
    };
  }

  function renderQuota(bot){
    var info = quotaInfo(bot);
    var bucketHtml = info.buckets.slice(0, 6).map(function(bucket){
      var name = text(bucket && (bucket.name || bucket.id || bucket.label), '额度桶');
      var value = bucket && bucket.remainingPercent != null ? formatPercent(bucket.remainingPercent) : '未知';
      var reset = bucket && bucket.resetAt ? ' · 重置 ' + formatDate(bucket.resetAt) : '';
      var duration = bucket && bucket.windowMinutes != null ? bucket.windowMinutes : (bucket && bucket.windowDurationMins != null ? bucket.windowDurationMins : null);
      var window = duration != null ? ' · ' + duration + ' 分钟窗口' : '';
      return '<div class="aw-quota-line"><span>' + escapeHtml(name) + '</span><span>' + escapeHtml(value + window + reset) + '</span></div>';
    }).join('');
    var restrictionHtml = info.restrictions.length ? '<ul class="aw-restrictions">' + info.restrictions.slice(0, 5).map(function(item){ return '<li>' + escapeHtml(item) + '</li>'; }).join('') + '</ul>' : '';
    var metadata = [];
    if (info.source) metadata.push('来源：' + info.source);
    if (info.observedAt) metadata.push('观测：' + info.observedAt);
    if (!metadata.length) metadata.push('来源与观测时间未返回');
    return '<div class="aw-quota">' +
      '<div class="aw-quota-head"><strong>额度</strong><span class="aw-quota-state"' + (info.tone ? ' data-tone="' + info.tone + '"' : '') + '>' + escapeHtml(info.label) + '</span></div>' +
      '<div class="aw-quota-line"><span>剩余</span><span>' + escapeHtml(info.remaining) + '</span></div>' +
      (info.resetAt ? '<div class="aw-quota-line"><span>重置时间</span><span>' + escapeHtml(info.resetAt) + '</span></div>' : '') +
      bucketHtml + restrictionHtml +
      '<p class="aw-quota-meta">' + escapeHtml(metadata.join(' · ')) + '</p>' +
      '</div>';
  }

  function renderFeatures(agent){
    var raw = agent && agent.features;
    var features = Array.isArray(raw) ? list(raw) : [];
    if (!features.length && raw && typeof raw === 'object') {
      features = Object.keys(raw).filter(function(key){ return raw[key] !== false && raw[key] != null && raw[key] !== 'unknown'; }).map(function(key){
        var value = raw[key];
        if (value === true) return key;
        return key + '：' + String(value);
      });
    }
    if (!features.length) return '';
    return '<div class="aw-feature-list" aria-label="智能体特性">' + features.slice(0, 8).map(function(feature){ return '<span class="aw-feature">' + escapeHtml(feature) + '</span>'; }).join('') + '</div>';
  }

  function renderSpecialtyPreview(specialties){
    var values = list(specialties);
    if (!values.length) return '';
    return '<div class="aw-specialty-preview" aria-label="已配置的擅长任务">' + values.slice(0, 6).map(function(item){ return '<span class="aw-specialty">' + escapeHtml(item) + '</span>'; }).join('') + '</div>';
  }

  function renderInstallation(agent, bot){
    var values = [];
    if (agent && agent.path) values.push('<span>路径：<code>' + escapeHtml(agent.path) + '</code></span>');
    if (agent && agent.bin) values.push('<span>命令：<code>' + escapeHtml(agent.bin) + '</code></span>');
    if (!values.length && bot && bot.version) values.push('<span>版本：<code>' + escapeHtml(bot.version) + '</code></span>');
    return values.length ? '<div class="aw-installation">' + values.join('<br>') + '</div>' : '';
  }

  function renderBotCard(bot, agents){
    var agent = agentFor(bot, agents);
    var available = isInstalled(bot, agent);
    var needsSetup = bot && bot.needsSetup === true;
    var draft = draftFor(bot);
    var modelOptions = modelList(bot);
    var modelStatus = normalizedStatus(bot && bot.modelStatus);
    var canChooseModel = available && modelStatus === 'live' && modelOptions.length > 0;
    var canEdit = available && !needsSetup;
    var canChat = available && !needsSetup;
    var statusLabel = needsSetup ? (available ? '需要重新绑定' : '需重新绑定 · 智能体不可用') : (available ? (modelStatus === 'live' ? '已绑定' : '已绑定 · ' + modelStatusLabel(bot.modelStatus)) : '智能体不可用');
    var statusTone = needsSetup ? (available ? 'warn' : 'error') : (available ? 'ok' : 'error');
    var botId = text(bot && bot.id);
    var name = text(bot && bot.name, agent && agent.name ? agent.name + ' Bot' : '未命名 Bot');
    var vendor = text(bot && bot.vendor, agent && agent.vendor);
    var version = text(bot && bot.version, agent && agent.version);
    var meta = [vendor, version ? 'v' + version : ''].filter(Boolean).join(' · ');
    if (!meta) meta = '本机智能体';
    var description = text(agent && agent.desc, '由这个 Bot 管理对应的本地智能体。');
    var modelNote = modelOptions.length ? modelStatusLabel(bot.modelStatus) : modelStatusLabel(bot.modelStatus);
    var effortModel = findModel(bot, draft.model);
    var efforts = effortModel && Array.isArray(effortModel.reasoningEfforts) ? list(effortModel.reasoningEfforts) : [];
    var detailsMeta = needsSetup ? '需重新绑定' : (modelStatus === 'live' && modelOptions.length ? '可选模型 ' + modelOptions.length + ' 个' : '模型信息未知');
    var specialtiesText = list(draft.specialties).join('\n');
    var setupNote = needsSetup ? '<p class="aw-setup-note">工作空间配置已导入；重新绑定本机智能体后，才能打开对话或修改模型、思考强度和擅长任务。</p>' : '';
    var setupAction = needsSetup ? '<div class="aw-setup-actions"><button class="btn primary" type="button" data-aw-rebind' + (available ? '' : ' disabled') + '>重新绑定本机智能体</button><span>' + (available ? '确认当前本机程序后恢复执行与配置编辑。' : '本机程序当前不可用，恢复安装后再绑定。') + '</span></div>' : '';
    var modelDisabled = !canChooseModel || needsSetup;
    // A reasoning selector with no real options should be inert. This also
    // prevents a stale effort from being submitted after switching to the
    // adapter's default model.
    var effortDisabled = !canEdit || !efforts.length;
    return '<article class="aw-agent-card" data-aw-bot="' + escapeHtml(botId) + '" data-installed="' + (available ? 'true' : 'false') + '" data-needs-setup="' + (needsSetup ? 'true' : 'false') + '">' +
      '<div class="aw-agent-card-header"><div class="aw-agent-card-heading"><div class="aw-agent-name">' + escapeHtml(name) + '</div><div class="aw-agent-meta">' + escapeHtml(meta) + (bot && bot.agentId != null ? ' · 智能体 ' + escapeHtml(bot.agentId) : '') + '</div></div><span class="aw-state-chip" data-tone="' + statusTone + '">' + escapeHtml(statusLabel) + '</span></div>' +
      '<p class="aw-agent-description">' + escapeHtml(description) + '</p>' +
      setupNote +
      setupAction +
      renderFeatures(agent) + renderSpecialtyPreview(draft.specialties) +
      '<details class="aw-details" data-aw-details="' + escapeHtml(botId) + '"><summary><span>配置与额度</span><span class="aw-disclosure-meta">' + escapeHtml(detailsMeta) + '</span></summary>' +
        '<div class="aw-detail-body"><div class="aw-config-grid">' +
          '<div class="aw-field"><label for="aw-model-' + escapeHtml(botId) + '">模型</label><select class="t" id="aw-model-' + escapeHtml(botId) + '" data-aw-model' + (modelDisabled ? ' disabled' : '') + '>' + renderModelOptions(bot, draft) + '</select><p class="aw-model-note">' + escapeHtml(modelNote) + '</p></div>' +
          '<div class="aw-field"><label for="aw-effort-' + escapeHtml(botId) + '">思考强度</label><select class="t" id="aw-effort-' + escapeHtml(botId) + '" data-aw-effort' + (effortDisabled ? ' disabled' : '') + '>' + renderReasoningOptions(bot, draft) + '</select><p class="aw-model-note">' + (efforts.length ? escapeHtml(efforts.length + ' 个实际返回选项') : '未返回可选强度') + '</p></div>' +
        '</div>' +
        '<div class="aw-specialty-field"><label for="aw-specialties-' + escapeHtml(botId) + '">擅长任务（每行一项，也可用逗号分隔）</label><textarea class="t" id="aw-specialties-' + escapeHtml(botId) + '" data-aw-specialties placeholder="例如：代码审查\n资料整理"' + (canEdit ? '' : ' disabled') + '>' + escapeHtml(specialtiesText) + '</textarea><p class="aw-configuration-note">职责说明来自本机智能体探测结果；这里保存的是你给这个 Bot 的任务标签。</p></div>' +
        renderQuota(bot) + renderInstallation(agent, bot) +
      '</div></details>' +
      '<div class="aw-agent-actions"><button class="btn" type="button" data-aw-inspect>读取最新状态</button><button class="btn" type="button" data-aw-chat' + (canChat ? '' : ' disabled') + '>打开对话</button><button class="btn primary" type="button" data-aw-save' + (canEdit ? '' : ' disabled') + '>保存</button><span class="aw-agent-row-status" data-aw-row-status role="status" aria-live="polite"></span></div>' +
      '</article>';
  }

  function renderCandidates(agents, bots){
    var bound = Object.create(null);
    bots.forEach(function(bot){ if (bot && bot.agentId != null) bound[String(bot.agentId)] = true; });
    var candidates = agents.filter(function(agent){ return agent && agent.installed === true && !bound[String(agent.id)]; });
    if (!candidates.length) return '';
    return '<section class="aw-candidates"><div class="aw-candidates-title">已检测到可接入智能体</div><p class="aw-candidates-note">点击上方“一键接入已安装智能体”，为下面的本机程序创建对应 Bot。</p><div class="aw-candidate-list">' + candidates.map(function(agent){
      var meta = [text(agent.vendor), agent.version ? 'v' + agent.version : ''].filter(Boolean).join(' · ');
      return '<div class="aw-candidate-row"><div><div class="aw-candidate-name">' + escapeHtml(text(agent.name, '未命名智能体')) + '</div><div class="aw-candidate-meta">' + escapeHtml(meta || '已安装，等待绑定') + '</div></div><span class="aw-state-chip" data-tone="ok">待接入</span></div>';
    }).join('') + '</div></section>';
  }

  function renderMissing(agents, bots){
    var rows = [];
    var seen = Object.create(null);
    agents.filter(function(agent){ return agent && agent.installed === false; }).forEach(function(agent){
      var id = 'agent:' + String(agent.id);
      if (seen[id]) return;
      seen[id] = true;
      rows.push({ name:text(agent.name, '未命名智能体'), meta:[text(agent.vendor), agent.version ? 'v' + agent.version : '未安装'].filter(Boolean).join(' · '), path:agent.path || agent.bin || '' });
    });
    bots.filter(function(bot){ return bot && bot.installed === false; }).forEach(function(bot){
      var id = 'bot:' + String(bot.id);
      if (seen[id]) return;
      seen[id] = true;
      rows.push({ name:text(bot.name, '未命名 Bot'), meta:'对应智能体不可用或未安装', path:'' });
    });
    if (!rows.length) return '';
    return rows.map(function(row){
      return '<div class="aw-missing-row"><div class="aw-missing-name">' + escapeHtml(row.name) + '</div><div class="aw-missing-meta">' + escapeHtml(row.meta) + (row.path ? ' · <code>' + escapeHtml(row.path) + '</code>' : '') + '</div></div>';
    }).join('');
  }

  function render(snapshot){
    if (!state.root) return;
    state.snapshot = snapshot || {};
    clearError();
    setLoading(false);
    var workspace = state.snapshot.workspace && typeof state.snapshot.workspace === 'object' ? state.snapshot.workspace : {};
    var agents = Array.isArray(state.snapshot.agents) ? state.snapshot.agents : [];
    var bots = Array.isArray(state.snapshot.bots) ? state.snapshot.bots : [];
    var installedAgents = agents.filter(function(agent){ return agent && agent.installed === true; });
    var title = query('#aw-workspace-title', state.root);
    var meta = query('#aw-workspace-meta', state.root);
    if (title) title.textContent = text(workspace.name, '智能体工作空间');
    if (meta) meta.textContent = installedAgents.length + ' 个已安装智能体 · ' + bots.length + ' 个已绑定 Bot';

    var listNode = query('#aw-agent-list', state.root);
    var empty = query('#aw-empty', state.root);
    var missing = query('#aw-missing', state.root);
    var missingList = query('#aw-missing-list', state.root);
    var missingCount = query('#aw-missing-count', state.root);
    var oldOpen = Object.create(null);
    queryAll('[data-aw-details]', listNode).forEach(function(details){ oldOpen[details.getAttribute('data-aw-details')] = details.open; });

    var listHtml = renderCandidates(agents, bots) + bots.map(function(bot){ return renderBotCard(bot, agents); }).join('');
    if (listNode) {
      listNode.innerHTML = listHtml;
      listNode.hidden = !listHtml;
      queryAll('[data-aw-details]', listNode).forEach(function(details){
        var id = details.getAttribute('data-aw-details');
        details.open = own(oldOpen, id) ? oldOpen[id] : false;
      });
    }

    var missingHtml = renderMissing(agents, bots);
    if (missingList) missingList.innerHTML = missingHtml;
    if (missingCount) {
      var count = missingHtml ? queryAll('.aw-missing-row', missingList).length : 0;
      missingCount.textContent = count ? '(' + count + ')' : '';
    }
    if (missing) missing.hidden = !missingHtml;
    if (empty) empty.hidden = !!listHtml || installedAgents.length > 0;

    var onboard = query('#aw-onboard', state.root);
    if (onboard) {
      onboard.setAttribute('data-no-agents', installedAgents.length ? 'false' : 'true');
      onboard.disabled = state.busy || !installedAgents.length;
    }
    if (!listHtml && !installedAgents.length && missingHtml) {
      if (empty) empty.hidden = true;
    }
    setBusy(state.busy);
  }

  function snapshotFocus(){
    var active = document.activeElement;
    if (!active || !state.root || !state.root.contains(active)) return null;
    var card = active.closest ? active.closest('[data-aw-bot]') : null;
    return {
      id: active.id || '',
      botId: card ? card.getAttribute('data-aw-bot') : '',
      field: active.getAttribute ? (active.getAttribute('data-aw-model') != null ? 'model' : (active.getAttribute('data-aw-effort') != null ? 'effort' : (active.getAttribute('data-aw-specialties') != null ? 'specialties' : ''))) : ''
    };
  }

  function restoreFocus(snapshot){
    if (!snapshot) return;
    var target = snapshot.id ? document.getElementById(snapshot.id) : null;
    if (!target && snapshot.botId && snapshot.field) {
      var escapedId = window.CSS && typeof window.CSS.escape === 'function' ? window.CSS.escape(snapshot.botId) : String(snapshot.botId).replace(/(["\\])/g, '\\$1');
      target = query('[data-aw-bot="' + escapedId + '"] [data-aw-' + snapshot.field + ']', state.root);
    }
    if (target && typeof target.focus === 'function') target.focus();
  }

  function acceptSnapshot(snapshot, message, tone){
    render(snapshot);
    notifyParent(snapshot);
    var errors = snapshot && Array.isArray(snapshot.errors) ? snapshot.errors.filter(function(item){ return item && (item.message || item.code); }) : [];
    if (errors.length) {
      var detail = errors.slice(0, 2).map(function(item){ return text(item.message, item.code || '读取失败'); }).join('；');
      if (errors.length > 2) detail += '；另有 ' + (errors.length - 2) + ' 项未完成';
      setStatus((message || '工作空间已更新') + '，但部分状态未读取：' + detail, 'warn');
    } else if (message) {
      setStatus(message, tone || 'ok');
    }
  }

  function request(method, payload, busyMessage, successMessage){
    if (!state.root) return Promise.reject(new Error('智能体工作空间尚未初始化'));
    var requestId = ++state.requestId;
    var focus = snapshotFocus();
    setBusy(true);
    setLoading(!state.snapshot);
    if (busyMessage) setStatus(busyMessage);
    return callBridge(method, payload).then(function(snapshot){
      if (requestId !== state.requestId) return snapshot;
      state.busy = false;
      acceptSnapshot(snapshot, successMessage, 'ok');
      restoreFocus(focus);
      setBusy(false);
      return snapshot;
    }).catch(function(error){
      if (requestId !== state.requestId) throw error;
      state.busy = false;
      setError(errorFrom(error));
      setStatus(error && error.message ? error.message : '请求失败', 'error');
      setBusy(false);
      throw error;
    });
  }

  function expose(promise){
    // The click handlers consume failures, but callers such as a legacy
    // openAgents wrapper may intentionally ignore the returned Promise. Mark
    // it handled here without hiding the rejection from callers that await it.
    promise.catch(function(){});
    return promise;
  }

  function open(){
    ensureInitialized();
    if (!state.root) return Promise.reject(new Error('智能体工作空间元素不存在'));
    if (!state.open) {
      var active = document.activeElement;
      state.focusBefore = active && active !== document.body ? active : null;
    }
    state.open = true;
    state.root.classList.remove('hidden');
    state.root.setAttribute('aria-hidden', 'false');
    if (!state.snapshot) {
      setLoading(true);
      setStatus('正在读取本机智能体…');
    }
    var promise = expose(request('agentWorkspaceSnapshot', {}, '', '已同步智能体工作空间'));
    window.setTimeout(function(){
      var button = query('#aw-refresh', state.root) || query('#aw-onboard', state.root);
      if (button && !state.busy) button.focus();
    }, 0);
    return promise;
  }

  function close(){
    ensureInitialized();
    if (!state.root) return;
    state.requestId += 1;
    state.open = false;
    // Restore controls before hiding the dialog. The in-flight promise is
    // invalidated above, so its eventual completion cannot re-disable them.
    setBusy(false);
    state.root.classList.add('hidden');
    state.root.setAttribute('aria-hidden', 'true');
    state.root.removeAttribute('aria-busy');
    var focus = state.focusBefore;
    state.focusBefore = null;
    if (typeof state.onClose === 'function') {
      try { state.onClose(); } catch (error) { console.warn('[agent-workspace] onClose failed', error); }
    }
    if (focus && focus.isConnected && typeof focus.focus === 'function') focus.focus();
  }

  function refresh(){
    ensureInitialized();
    if (!state.root) return Promise.reject(new Error('智能体工作空间尚未初始化'));
    return expose(request('refreshAgentWorkspace', {}, '正在刷新本机智能体状态…', '已刷新本机智能体状态'));
  }

  function onboard(){
    ensureInitialized();
    return expose(request('onboardAgentWorkspace', {}, '正在接入智能体并读取可用状态…', '已更新智能体工作空间'));
  }

  function botFromEvent(target){
    var card = target && target.closest ? target.closest('[data-aw-bot]') : null;
    if (!card) return null;
    var id = card.getAttribute('data-aw-bot');
    var bots = state.snapshot && Array.isArray(state.snapshot.bots) ? state.snapshot.bots : [];
    for (var index = 0; index < bots.length; index += 1) if (String(bots[index].id) === String(id)) return { card:card, bot:bots[index], id:String(id) };
    return { card:card, bot:null, id:String(id) };
  }

  function parseSpecialties(value){
    return String(value || '').split(/[\n,，]/).map(function(item){ return item.trim(); }).filter(Boolean).slice(0, 24);
  }

  function updateDraftFromCard(item){
    if (!item || !item.id) return null;
    var draft = draftFor(item.bot || { id:item.id });
    var model = query('[data-aw-model]', item.card);
    var effort = query('[data-aw-effort]', item.card);
    var specialties = query('[data-aw-specialties]', item.card);
    if (model) setDraftField(draft, 'model', model.value || '');
    if (effort) setDraftField(draft, 'reasoningEffort', effort.value || '');
    if (specialties) setDraftField(draft, 'specialties', parseSpecialties(specialties.value));
    if (draft.dirty && (draft.dirty.model || draft.dirty.reasoningEffort || draft.dirty.specialties)) state.drafts[item.id] = draft;
    else delete state.drafts[item.id];
    return draft;
  }

  function syncEffortSelect(item){
    if (!item || !item.bot) return;
    var draft = updateDraftFromCard(item);
    var effort = query('[data-aw-effort]', item.card);
    if (!effort) return;
    var options = renderReasoningOptions(item.bot, draft);
    effort.innerHTML = options;
    var model = findModel(item.bot, draft.model);
    var efforts = model && Array.isArray(model.reasoningEfforts) ? list(model.reasoningEfforts) : [];
    var nextEffort = '';
    if (model && efforts.length) {
      nextEffort = efforts.indexOf(draft.reasoningEffort) >= 0 ? draft.reasoningEffort :
        (model.defaultReasoningEffort && efforts.indexOf(String(model.defaultReasoningEffort)) >= 0 ? String(model.defaultReasoningEffort) : '');
    }
    if (draft.reasoningEffort !== nextEffort) setDraftField(draft, 'reasoningEffort', nextEffort);
    effort.disabled = !efforts.length || item.bot.installed !== true || item.bot.needsSetup === true;
    effort.value = draft.reasoningEffort || '';
  }

  function setRowStatus(card, message, tone){
    var node = query('[data-aw-row-status]', card);
    if (!node) return;
    node.textContent = message || '';
    if (tone) node.setAttribute('data-tone', tone); else node.removeAttribute('data-tone');
  }

  function inspectBot(item){
    if (!item || !item.id) return;
    setRowStatus(item.card, '正在读取…');
    request('refreshAgentWorkspace', { botId:item.id }, '正在读取该 Bot 的最新状态…', '已读取最新状态').catch(function(error){ setRowStatus(item.card, error.message || '读取失败', 'error'); });
  }

  function rebindBot(item){
    if (!item || !item.id || !item.bot || item.bot.needsSetup !== true || item.bot.installed !== true) return;
    // The imported model/effort/specialties stay read-only until the host
    // confirms this exact local agent again. The rebind call is explicit and
    // scoped to the host Bot; the global onboard action remains create-only.
    delete state.drafts[item.id];
    setRowStatus(item.card, '正在重新绑定…');
    request('onboardAgentWorkspace', { botId:item.id }, '正在重新绑定本机智能体…', '已重新绑定本机智能体').then(function(){
      setRowStatus(item.card, '已重新绑定', 'ok');
    }).catch(function(error){ setRowStatus(item.card, error.message || '重新绑定失败', 'error'); });
  }

  function configureBot(item){
    if (!item || !item.id || !item.bot || item.bot.installed !== true) return;
    var draft = updateDraftFromCard(item);
    var modelControl = query('[data-aw-model]', item.card);
    var effortControl = query('[data-aw-effort]', item.card);
    var payload = { botId:item.id, specialties:draft.specialties };
    // Preserve an existing model when the adapter has not returned a live
    // inventory. Sending it back for validation would turn a specialties-only
    // edit into a false MODEL_UNAVAILABLE failure.
    if (modelControl && !modelControl.disabled) {
      payload.model = draft.model || null;
      // Selecting the default model also clears any previously selected
      // reasoning effort, even while the effort control is disabled because
      // the default has no model-specific options.
      payload.reasoningEffort = effortControl && !effortControl.disabled ? (draft.reasoningEffort || null) : null;
    } else if (effortControl && !effortControl.disabled) {
      payload.reasoningEffort = draft.reasoningEffort || null;
    }
    setRowStatus(item.card, '正在保存…');
    request('configureAgentWorkspace', payload, '正在保存 Bot 配置…', '已保存 Bot 配置').then(function(){
      setRowStatus(item.card, '已保存', 'ok');
    }).catch(function(error){ setRowStatus(item.card, error.message || '保存失败', 'error'); });
  }

  function openBot(item){
    if (!item || !item.id || !item.bot || item.bot.installed !== true || typeof state.onOpenBot !== 'function') return;
    try { state.onOpenBot(item.id, item.bot); } catch (error) { setRowStatus(item.card, error.message || '无法打开对话', 'error'); }
  }

  function bind(){
    if (!state.root || state.bound) return;
    state.bound = true;
    state.root.classList.add('aw-mask');
    state.root.setAttribute('aria-hidden', 'true');
    state.root.addEventListener('click', function(event){
      var target = event.target;
      if (target === state.root) { close(); return; }
      var closeButton = target.closest ? target.closest('[data-aw-close]') : null;
      if (closeButton) { event.preventDefault(); close(); return; }
      if (target.closest && target.closest('#aw-refresh')) { event.preventDefault(); refresh().catch(function(){}); return; }
      if (target.closest && target.closest('#aw-onboard')) { event.preventDefault(); onboard().catch(function(){}); return; }
      if (target.closest && target.closest('#aw-error-retry')) { event.preventDefault(); refresh().catch(function(){}); return; }
      var item = botFromEvent(target);
      if (!item) return;
      if (target.closest('[data-aw-rebind]')) { event.preventDefault(); rebindBot(item); return; }
      if (target.closest('[data-aw-inspect]')) { event.preventDefault(); inspectBot(item); return; }
      if (target.closest('[data-aw-save]')) { event.preventDefault(); configureBot(item); return; }
      if (target.closest('[data-aw-chat]')) { event.preventDefault(); openBot(item); return; }
    });
    state.root.addEventListener('input', function(event){
      var target = event.target;
      if (!target || !target.closest) return;
      var item = botFromEvent(target);
      if (!item) return;
      if (target.matches('[data-aw-specialties]')) updateDraftFromCard(item);
    });
    state.root.addEventListener('change', function(event){
      var target = event.target;
      var item = botFromEvent(target);
      if (!item) return;
      if (target.matches('[data-aw-model]')) syncEffortSelect(item);
      else if (target.matches('[data-aw-effort], [data-aw-specialties]')) updateDraftFromCard(item);
    });
    document.addEventListener('keydown', function(event){
      if (!state.open || event.key !== 'Escape') return;
      if (typeof state.esc === 'function') {
        try { if (state.esc(event) === true) return; } catch (_) {}
      }
      event.preventDefault();
      close();
    });
  }

  function init(options){
    options = options || {};
    if (options.bridge) state.bridge = options.bridge;
    else if (!state.bridge && window.grokbot) state.bridge = window.grokbot;
    if (own(options, 'onState')) state.onState = options.onState;
    if (own(options, 'onOpenBot')) state.onOpenBot = options.onOpenBot;
    if (own(options, 'onClose')) state.onClose = options.onClose;
    if (own(options, 'esc')) state.esc = options.esc;
    state.root = state.root || document.getElementById('agent-mask');
    state.initialized = true;
    bind();
    return api;
  }

  function ensureInitialized(){
    if (!state.initialized) init({ bridge:window.grokbot });
    else if (!state.bridge && window.grokbot) state.bridge = window.grokbot;
  }

  var api = { init:init, open:open, close:close, refresh:refresh };
  window.OpenBotAgentWorkspace = api;
})();
