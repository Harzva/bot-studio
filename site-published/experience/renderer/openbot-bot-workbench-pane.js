(function(global){
  'use strict';
  var SLASH_HOST_PATH_PREFIXES = new Set([
    'Users', 'Volumes', 'System', 'Library', 'Applications', 'private',
    'tmp', 'var', 'etc', 'opt', 'usr', 'bin', 'sbin', 'home', 'root', 'dev'
  ]);
  var SLASH_BUILTIN_COMMANDS = Object.freeze([
    { slug: 'a2ui', nameZh: '交互清单', nameEn: 'Checklist', descZh: '生成可勾选的 A2UI 交互清单', descEn: 'Draft an interactive A2UI checklist' },
    { slug: 'page', nameZh: '页面草稿', nameEn: 'Page', descZh: '新建或更新当前 Bot 页面', descEn: 'Create or update a Bot page' }
  ]);
  var SKILL_SOURCE_LABELS = Object.freeze({
    bot: ['Bot 专属', 'Bot private'],
    'bot-private': ['Bot 专属', 'Bot private'],
    private: ['Bot 专属', 'Bot private'],
    'attached-local': ['已绑定本机', 'Local attached'],
    attached: ['已绑定本机', 'Local attached'],
    local: ['已绑定本机', 'Local attached'],
    pool: ['已绑定本机', 'Local attached'],
    project: ['工程', 'Project'],
    workspace: ['工程', 'Project']
  });
  function sanitizeSkillError(error, fallback){
    var raw = error && typeof error === 'object' && error.message != null
      ? String(error.message)
      : (typeof error === 'string' ? error : '');
    var cleaned = raw.replace(/^Error invoking remote method\s+['"][^'"]+['"]\s*:\s*/i, '').replace(/^Error:\s*/i, '').trim();
    if (!cleaned || /^[A-Z][A-Z0-9_]{2,}$/.test(cleaned)) return fallback;
    return cleaned;
  }
  function isPersonalLocalBot(bot){
    if (!bot || typeof bot !== 'object') return false;
    return (!bot.executionLocation || bot.executionLocation === 'local') &&
      !bot.nodeHostId && !bot.workspaceInstanceId && !bot.spaceId && !bot.orgScoped;
  }
  function skillSlugFallback(raw){
    var slug = String(raw?.slug || raw?.id || raw?.name || '').trim();
    return slug.slice(0, 120);
  }
  function normalizeSkillItem(raw, fallbackKind){
    if (!raw || typeof raw !== 'object') return null;
    var slug = skillSlugFallback(raw);
    var name = String(raw.name || raw.title || slug).trim();
    if (!slug && !name) return null;
    var sourceKind = String(raw.sourceKind || raw.source || raw.layer || fallbackKind || 'bot').trim();
    return {
      slug: slug || name.slice(0, 120),
      id: String(raw.id || slug || name).trim(),
      name: name || slug,
      summary: String(raw.summary || raw.description || raw.desc || '').trim(),
      sourceKind: sourceKind,
      agentOrigin: String(raw.agentOrigin || raw.provider || raw.origin || raw.sourceAgent || '').trim(),
      runtimes: Array.isArray(raw.runtimes) ? raw.runtimes.map(function(r){ return String(r || '').trim(); }).filter(Boolean) : [],
      disabled: raw.disabled === true || raw.enabled === false,
      overriddenByBot: raw.overriddenByBot === true || raw.overridden === true || Boolean(raw.overriddenBy) || Boolean(raw.shadowedBy),
      requiresLocalCli: raw.requiresLocalCli === true,
      attached: raw.attached === true,
      triggers: Array.isArray(raw.triggers) ? raw.triggers.map(function(t){ return String(t || '').trim(); }).filter(Boolean) : []
    };
  }
  function normalizeSkillsSnapshot(res, bot){
    var layers = res && typeof res === 'object' && res.layers && typeof res.layers === 'object' ? res.layers : {};
    var shadowedSet = new Set(
      (Array.isArray(res?.shadowed) ? res.shadowed : []).map(function(item){
        return typeof item === 'string' ? item : String(item?.slug || item?.id || '');
      }).filter(Boolean)
    );
    var activeList = (Array.isArray(layers.enabled) ? layers.enabled : [])
      .map(function(item){ return normalizeSkillItem(item, 'bot'); }).filter(Boolean);
    var disabledList = (Array.isArray(res?.disabled) ? res.disabled : [])
      .map(function(item){
        var normalized = normalizeSkillItem(item, 'bot');
        if (normalized) normalized.disabled = true;
        return normalized;
      }).filter(Boolean);
    var enabled = [];
    var seenEnabled = new Set();
    activeList.concat(disabledList).forEach(function(item){
      if (!seenEnabled.has(item.slug)){
        seenEnabled.add(item.slug);
        enabled.push(item);
      }
    });
    var activeSlugs = new Set(activeList.filter(function(item){ return !item.disabled; }).map(function(item){ return item.slug; }));
    var personalLocal = res?.isPersonalLocal !== undefined ? Boolean(res.isPersonalLocal) : isPersonalLocalBot(bot);
    var pool = personalLocal
      ? (Array.isArray(layers.pool) ? layers.pool : [])
        .map(function(item){ return normalizeSkillItem(item, 'pool'); })
        .filter(function(item){ return item && !item.attached && !seenEnabled.has(item.slug); })
      : [];
    var agentNative = (Array.isArray(layers.agentNative) ? layers.agentNative : [])
      .map(function(item){
        var normalized = normalizeSkillItem(item, 'agent-native');
        if (normalized && (normalized.overriddenByBot || shadowedSet.has(normalized.slug) || activeSlugs.has(normalized.slug))) {
          normalized.overriddenByBot = true;
        }
        return normalized;
      }).filter(Boolean);
    return {
      ok: res?.ok !== false,
      botId: String(res?.botId || bot?.id || ''),
      isPersonalLocal: personalLocal,
      enabled: enabled,
      active: activeList.filter(function(item){ return !item.disabled; }),
      pool: pool,
      agentNative: agentNative
    };
  }
  function skillSourceBadgeInfo(item, tr){
    var kind = String(item?.sourceKind || 'bot').toLowerCase();
    var pair = SKILL_SOURCE_LABELS[kind] || ['手艺', 'Skill'];
    var cls = kind === 'bot' || kind === 'bot-private' || kind === 'private'
      ? 'is-bot'
      : (kind === 'project' || kind === 'workspace' ? 'is-project' : 'is-attached');
    return { label: tr(pair[0], pair[1]), cls: cls };
  }
  function skillNativeOriginInfo(item, tr){
    if (item?.overriddenByBot) return { label: tr('已由 Bot 专属覆盖', 'Overridden by Bot'), cls: 'is-overridden' };
    var hints = [item?.agentOrigin || '', item?.sourceKind || ''].concat(Array.isArray(item?.runtimes) ? item.runtimes : []).join(' ').toLowerCase();
    if (hints.indexOf('codex') >= 0 && hints.indexOf('claude') >= 0) return { label: tr('Codex / Claude 原生', 'Codex / Claude native'), cls: '' };
    if (hints.indexOf('codex') >= 0) return { label: tr('Codex 原生', 'Codex native'), cls: '' };
    if (hints.indexOf('claude') >= 0) return { label: tr('Claude 原生', 'Claude native'), cls: '' };
    return { label: tr('引擎原生', 'Engine native'), cls: '' };
  }
  function skillSearchMatches(item, query){
    var q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    if (String(item.slug || '').toLowerCase().indexOf(q) >= 0) return true;
    if (String(item.name || '').toLowerCase().indexOf(q) >= 0) return true;
    if (String(item.summary || '').toLowerCase().indexOf(q) >= 0) return true;
    return Array.isArray(item.triggers) && item.triggers.some(function(t){ return t.toLowerCase().indexOf(q) >= 0; });
  }
  function isInsideCodeContext(text, upToIndex){
    var prefix = String(text || '').slice(0, upToIndex);
    var lines = prefix.split(/\r?\n/);
    var fenced = false;
    for (var i = 0; i < lines.length; i++){
      if (/^[ \t]{0,3}(?:```|~~~)/.test(lines[i])) fenced = !fenced;
    }
    if (fenced) return true;
    var currentLine = lines[lines.length - 1] || '';
    var ticks = 0;
    for (var j = 0; j < currentLine.length; j++){
      if (currentLine.charCodeAt(j) === 96 && currentLine.charCodeAt(j - 1) !== 92) ticks++;
    }
    return ticks % 2 === 1;
  }
  var SLASH_BEFORE_BOUNDARY_RE = /[\s([{}"'（【「《〈“‘，、；：\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
  function parseSlashQuery(value, caret, knownSlugs){
    var text = String(value || '');
    var pos = typeof caret === 'number' && caret >= 0 ? Math.min(caret, text.length) : text.length;
    var before = text.slice(0, pos);
    var after = text.slice(pos);
    if (/^\//.test(after)) return null;
    var match = before.match(/(\/([^\s/]*))$/);
    if (!match) return null;
    var token = match[1];
    var query = match[2] || '';
    var slashIndex = pos - token.length;
    if (slashIndex > 0 && !SLASH_BEFORE_BOUNDARY_RE.test(before.charAt(slashIndex - 1))) return null;
    if (isInsideCodeContext(text, slashIndex)) return null;
    if (query && SLASH_HOST_PATH_PREFIXES.has(query) && (!knownSlugs || !knownSlugs.has(query))) return null;
    return { slashIndex: slashIndex, endIndex: pos, query: query };
  }
  function extractExplicitSlashTokens(text, knownSlugs){
    var raw = String(text || '');
    if (!raw || raw.indexOf('/') < 0) return [];
    var out = [];
    var seen = new Set();
    var lines = raw.split(/\r?\n/);
    var fenced = false;
    for (var li = 0; li < lines.length; li++){
      var line = lines[li];
      if (/^[ \t]{0,3}(?:```|~~~)/.test(line)){ fenced = !fenced; continue; }
      if (fenced) continue;
      // Strip inline backtick spans and URLs while preserving boundary positions
      var cleanLine = line.replace(/`[^`]*`/g, ' ').replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>()[\]{}"']+/g, ' ');
      var re = /\/([A-Za-z0-9_.\-\u4e00-\u9fff]{1,120})(?=$|[\s,，。！？；：、.!?;:)\]}"'”’/])/g;
      var m;
      while ((m = re.exec(cleanLine)) !== null){
        var slashIdx = m.index;
        if (slashIdx > 0 && !SLASH_BEFORE_BOUNDARY_RE.test(cleanLine.charAt(slashIdx - 1))) continue;
        var nextIdx = slashIdx + m[0].length;
        if (cleanLine.charAt(nextIdx) === '/') continue;
        var slug = m[1];
        var lower = slug.toLowerCase();
        if (lower === 'a2ui' || lower === 'page') continue;
        if (knownSlugs && knownSlugs.size > 0){
          if (!knownSlugs.has(slug)) continue;
        } else if (SLASH_HOST_PATH_PREFIXES.has(slug)){
          continue;
        }
        if (!seen.has(slug)){
          seen.add(slug);
          out.push(slug);
          if (out.length >= 10) return out;
        }
      }
    }
    return out;
  }
  function removeSlashMatchFromInput(input, match, replacement){
    if (!input || !match) return;
    var val = String(input.value || '');
    var before = val.slice(0, match.slashIndex);
    var after = val.slice(match.endIndex);
    var nextText = '';
    var nextCaret = 0;
    if (typeof replacement === 'string' && replacement.length > 0){
      var insert = replacement + (/^[ \t]/.test(after) ? '' : ' ');
      nextText = before + insert + after;
      nextCaret = before.length + insert.length;
    } else if (!after){
      nextText = before.replace(/[ \t]+$/, '');
      nextCaret = nextText.length;
    } else if (/^[ \t]/.test(after) && (before === '' || /[ \t]$/.test(before))){
      nextText = before + after.replace(/^[ \t]+/, '');
      nextCaret = before.length;
    } else {
      nextText = before + after;
      nextCaret = before.length;
    }
    input.value = nextText;
    if (typeof input.setSelectionRange === 'function'){
      try { input.setSelectionRange(nextCaret, nextCaret); } catch (_){}
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  }
  function formatReceiptPillText(receipt, tr){
    if (!receipt || typeof receipt !== 'object') return '';
    var rawLabel = typeof receipt.label === 'string' ? receipt.label.trim() : '';
    if (rawLabel && /[（(]/.test(rawLabel)){
      return rawLabel.charAt(0) === '✦' ? rawLabel : ('✦ ' + rawLabel);
    }
    var slug = String(receipt.slug || receipt.name || '').trim();
    if (!slug) return rawLabel ? (rawLabel.charAt(0) === '✦' ? rawLabel : ('✦ ' + rawLabel)) : '';
    var srcMap = {
      bot: ['Bot 专属', 'Bot private'],
      'bot-private': ['Bot 专属', 'Bot private'],
      'attached-local': ['本机技能', 'Local skill'],
      attached: ['本机技能', 'Local skill'],
      pool: ['本机技能', 'Local skill'],
      local: ['本机技能', 'Local skill'],
      project: ['工程技能', 'Project skill'],
      'agent-native': ['引擎原生', 'Native skill']
    };
    var delivMap = {
      'codex-native': ['Codex 原生注入', 'Codex native'],
      native: ['原生注入', 'Native'],
      prompt: ['Prompt 注入', 'Prompt'],
      advisory: ['文字参考', 'Text guidance']
    };
    var srcPair = receipt.sourceKind ? (srcMap[String(receipt.sourceKind).toLowerCase()] || ['本机技能', 'Skill']) : null;
    var delivPair = receipt.delivery ? delivMap[String(receipt.delivery).toLowerCase()] : null;
    var detailParts = [];
    if (srcPair) detailParts.push(tr(srcPair[0], srcPair[1]));
    if (delivPair) detailParts.push(tr(delivPair[0], delivPair[1]));
    var detail = detailParts.join(' · ');
    if (receipt.mode === 'explicit' || receipt.invocation === 'explicit'){
      return tr(
        '✦ 已显式加载 /' + slug + (detail ? ('（' + detail + '）') : ''),
        '✦ Loaded /' + slug + (detail ? (' (' + detail + ')') : '')
      );
    }
    var autoLabel = receipt.name || ('/' + slug);
    return tr(
      '✦ 自动触发：' + autoLabel + (srcPair ? ('（' + tr(srcPair[0], srcPair[1]) + '）') : ''),
      '✦ Auto-triggered: ' + autoLabel + (srcPair ? (' (' + tr(srcPair[0], srcPair[1]) + ')') : '')
    );
  }
  function formatAdvisoryText(advisory, tr){
    if (typeof advisory === 'string') return advisory;
    if (!advisory || typeof advisory !== 'object') return '';
    if (typeof advisory.message === 'string' && advisory.message.trim()) return advisory.message.trim();
    var slug = String(advisory.slug || advisory.name || '').trim();
    var prefix = slug ? ('/' + slug + ' ') : '';
    return tr(
      prefix + '需要本机命令或脚本执行能力；当前 Bot 未开启本机执行工具，以上先按文字建议为你展开。',
      prefix + 'requires local CLI or script tools; this Bot is chat-only, so text guidance is shown above.'
    );
  }
  function mountSharedWorkbench({ bridge, tr, element, button }) {
    const section = element('section');
    section.id = 'workbench-shared-dsh';
    section.className = 'bot-workbench-shared-dsh';
    section.hidden = true;
    const provider = element('select');
    const action = element('select');
    const args = element('textarea');
    provider.id = 'workbench-shared-dsh-provider';
    action.id = 'workbench-shared-dsh-action';
    args.id = 'workbench-shared-dsh-arguments';
    args.rows = 3;
    args.maxLength = 2400;
    args.spellcheck = false;
    args.setAttribute('aria-invalid', 'false');
    const providerLabel = element('label', tr('提供工作台的 Bot', 'Workbench provider'));
    const actionLabel = element('label', tr('动作', 'Action'));
    const argsLabel = element('label', tr('参数（JSON）', 'Arguments (JSON)'));
    const argsError = element('p');
    argsError.id = 'workbench-shared-dsh-arguments-error';
    argsError.className = 'cfg-note';
    argsError.hidden = true;
    providerLabel.htmlFor = provider.id;
    actionLabel.htmlFor = action.id;
    argsLabel.htmlFor = args.id;
    const accessStatus = element('p');
    const runStatus = element('p');
    for (const region of [accessStatus, runStatus]) {
      region.className = 'cfg-note';
      region.setAttribute('role', 'status');
    }
    runStatus.id = 'workbench-shared-dsh-run-status';
    const actions = element('div');
    const bindingButtons = element('div');
    const runButtons = element('div');
    const receiptButtons = element('div');
    const receiptRow = element('p');
    const receiptId = element('code');
    const result = element('pre');
    const schema = element('div');
    schema.className = 'bot-workbench-schema-box';
    const schemaBody = element('pre');
    actions.className = 'bot-workbench-shared-dsh-actions';
    bindingButtons.className = runButtons.className = receiptButtons.className = 'bot-workbench-dsh-card-actions';
    receiptRow.className = 'cfg-note';
    schemaBody.className = result.className = 'bot-workbench-output';
    schemaBody.hidden = true;
    const schemaToggle = button(tr('参数说明', 'Argument schema'), 'workbench-shared-dsh-schema', () => {
      schema.open = !schema.open;
    });
    schemaToggle.className = 'ob-wb-tbtn is-primary';
    schemaToggle.setAttribute('aria-expanded', 'false');
    Object.defineProperty(schema, 'open', {
      configurable: true,
      get() { return !schemaBody.hidden; },
      set(val) {
        const next = Boolean(val);
        schemaBody.hidden = !next;
        schemaToggle.setAttribute('aria-expanded', String(next));
      },
    });
    schema.append(schemaToggle, schemaBody);
    receiptRow.append(tr('请求编号 ', 'Request ID '), receiptId);
    const save = button(tr('保存授权', 'Grant access'), 'workbench-shared-dsh-bind', () => bind(provider.value));
    const unbind = button(tr('解除授权', 'Revoke access'), 'workbench-shared-dsh-unbind', () => bind(null));
    const run = button(tr('请求执行', 'Request run'), 'workbench-shared-dsh-run', invoke);
    const retry = button(tr('重试读取工作台', 'Retry loading workbench'), 'workbench-shared-dsh-retry', () => {
      if (botId && !busy) void loadCatalog(invalidate());
    });
    retry.hidden = true;
    const read = button(tr('查询回执', 'Check receipt'), 'workbench-shared-dsh-read', () => {
      const request = displayedRequest();
      if (request) void checkReceipt(epoch, request, 0);
    });
    bindingButtons.append(save, unbind);
    runButtons.append(run);
    receiptButtons.append(read);
    actions.append(actionLabel, action, argsLabel, args, argsError, schema, runButtons);
    section.append(element('h3', tr('共享 DSH 工作台', 'Shared DSH workbench')),
      providerLabel, provider, bindingButtons, accessStatus, retry, actions, runStatus, receiptRow, receiptButtons, result);

    const attempts = new Map();
    const actionAttempts = new Map();
    let botId = null, bound = null, catalog = null, revision = '', choices = [], timer, epoch = 0, reading = 0, busy = false;
    const available = ['Catalog', 'Bind', 'View', 'Invoke', 'Status']
      .every(suffix => typeof bridge?.['sharedDshWorkbench' + suffix] === 'function');
    function scope() { return `${botId}:${bound}`; }
    function active(token) { return token === epoch && !section.hidden; }
    function currentChoice() { return choices[Number(action.value)]; }
    function actionKey(panelId, actionId) { return JSON.stringify([scope(), panelId, actionId]); }
    function displayedRequest() {
      const latest = attempts.get(scope());
      const selected = currentChoice();
      if (!selected || ['submitting', 'accepted'].includes(latest?.status)) return latest;
      return actionAttempts.get(actionKey(selected.panel.id, selected.action.id));
    }
    function invalidate() { clearTimeout(timer); reading++; return ++epoch; }
    function isBound() { return !!bound && provider.value === bound; }
    function option(value, text) {
      const node = element('option', text);
      node.value = value;
      return node;
    }

    function showRequest() {
      const request = !busy && isBound() ? displayedRequest() : null;
      const selected = currentChoice();
      const uncertain = request?.status === 'unknown' && request.panelId === selected?.panel.id && request.actionId === selected?.action.id;
      run.disabled = !selected || ['submitting', 'accepted'].includes(request?.status) || uncertain;
      read.hidden = !request || !['accepted', 'unknown'].includes(request.status);
      receiptButtons.hidden = read.hidden;
      receiptRow.hidden = !request || ['submitting', 'rejected'].includes(request.status);
      receiptId.textContent = request?.id || '';
      result.hidden = request?.result === undefined;
      result.textContent = result.hidden ? '' : JSON.stringify(request.result, null, 2);
      const statuses = {
        submitting: tr('正在提交执行请求。', 'Submitting the action request.'),
        accepted: tr('等待桌面确认或执行结果。', 'Waiting for desktop approval or a result.'),
        completed: tr('动作已完成。', 'Action completed.'),
        canceled: tr('已取消。', 'Canceled.'),
        failed: tr('动作未完成。', 'Action did not complete.'),
        unknown: tr('结果待确认，请查询原回执。', 'Result uncertain. Check the original receipt.'),
        rejected: tr('工作台正忙，未受理这次请求。请稍后重试。', 'Workbench busy. This request was not accepted. Try again shortly.'),
      };
      if (request?.code === 'DSH_WORKBENCH_STALE') runStatus.textContent = tr('工作台已更新，请重新选择动作。', 'Workbench updated. Choose the action again.');
      else runStatus.textContent = statuses[request?.status] || '';
      if (request?.status === 'completed' && request.resultOmitted) {
        runStatus.textContent = tr('动作已完成，结果无法在此显示。', 'Action completed. The result cannot be displayed here.');
      }
      runStatus.hidden = !runStatus.textContent;
    }

    function showArgumentsError(message = '') {
      argsError.textContent = message;
      argsError.hidden = !message;
      args.setAttribute('aria-invalid', message ? 'true' : 'false');
      if (message) args.setAttribute('aria-describedby', argsError.id);
      else args.removeAttribute('aria-describedby');
    }

    function showChoice() {
      const selected = currentChoice();
      args.value = '{}';
      showArgumentsError();
      args.disabled = !selected;
      schema.open = false;
      schema.hidden = !selected?.action.inputSchema;
      schemaBody.textContent = schema.hidden ? '' : JSON.stringify(selected.action.inputSchema, null, 2);
      showRequest();
    }

    async function loadView(token, notice = '') {
      revision = '';
      choices = [];
      action.replaceChildren();
      actions.hidden = true;
      retry.hidden = true;
      showRequest();
      if (!isBound()) return;
      const result = await bridge.sharedDshWorkbenchView(botId).catch(() => null);
      if (!active(token) || !isBound()) return;
      const showAccess = message => { accessStatus.textContent = notice ? `${notice} ${message}` : message; };
      const view = result?.workbench;
      if (!result?.ok || view?.botId !== bound || !/^[a-f0-9]{64}$/.test(view.revision || '') || !Array.isArray(view.panels)) {
        showAccess(tr('无法读取已授权的工作台。', 'Could not load the authorized workbench.'));
        retry.hidden = false;
        return;
      }
      revision = view.revision;
      choices = view.panels.flatMap(panel => Array.isArray(panel?.actions)
        ? panel.actions.filter(item => typeof item?.id === 'string').map(action => ({ panel, action })) : []);
      if (!choices.length) {
        showAccess(tr('这个工作台暂无可调用的动作。', 'No callable actions on this workbench.'));
        return;
      }
      showAccess(catalog?.agentTools
        ? tr('可在此操作，也可请当前 Bot 在对话中使用。', 'Run an action here or ask this Bot to use it in chat.')
        : tr('可从此处操作共享工作台。', 'Run shared workbench actions here.'));
      choices.forEach(({ panel, action: item }, index) => action.append(option(String(index), `${panel.title || panel.id} / ${item.title || item.id}`)));
      action.value = '0';
      actions.hidden = false;
      showChoice();
      const request = displayedRequest();
      if (request && ['accepted', 'unknown'].includes(request.status)) void checkReceipt(token, request, 0);
    }

    function formState() {
      provider.disabled = busy || !catalog;
      save.disabled = provider.disabled || !provider.value || provider.value === bound;
      unbind.hidden = !bound;
      unbind.disabled = provider.disabled;
    }

    function showCatalog(next, token, notice = '') {
      catalog = next;
      bound = typeof next.providerBotId === 'string' ? next.providerBotId : null;
      provider.replaceChildren(option('', tr('选择提供方', 'Choose a provider')));
      const providers = Array.isArray(next.providers) ? next.providers : [];
      for (const row of providers) {
        const name = row.name || row.botId;
        const duplicate = providers.some(other => other.botId !== row.botId && (other.name || other.botId) === name);
        provider.append(option(row.botId, duplicate ? `${name} · ${row.botId}` : name));
      }
      if (bound && !providers.some(row => row.botId === bound)) provider.append(option(bound, tr('已授权的 Bot 不可用', 'Authorized Bot unavailable')));
      provider.value = bound || '';
      formState();
      if (!providers.length && !bound) accessStatus.textContent = tr('暂无提供工作台的本机 DSH Bot。', 'No local DSH Bots are providing a workbench.');
      else accessStatus.textContent = bound ? tr('正在读取共享工作台。', 'Loading shared workbench.') : notice;
      void loadView(token, notice);
    }

    async function loadCatalog(token, notice = '') {
      retry.hidden = true;
      actions.hidden = true;
      accessStatus.textContent = tr('正在读取工作台来源。', 'Loading workbench providers.');
      const response = await bridge.sharedDshWorkbenchCatalog(botId).catch(() => null);
      if (!active(token)) return;
      if (response?.ok) showCatalog(response, token, notice);
      else {
        const error = tr('无法读取工作台来源。', 'Could not load workbench providers.');
        accessStatus.textContent = notice ? notice + ' ' + error : error;
        retry.hidden = false;
      }
    }

    async function bind(next) {
      if (!botId || busy || next === bound) return;
      const token = invalidate();
      busy = true;
      retry.hidden = true;
      actions.hidden = true;
      showRequest();
      formState();
      accessStatus.textContent = tr('正在更新授权。', 'Updating access.');
      try {
        const response = await bridge.sharedDshWorkbenchBind(botId, next).catch(() => null);
        if (!active(token)) return;
        if (response?.ok && response.providerBotId === next) {
          busy = false;
          showCatalog(response, token, next ? '' : tr('已解除授权。', 'Access revoked.'));
          return;
        }
        accessStatus.textContent = tr('正在核对当前授权。', 'Checking current access.');
        const confirmed = await bridge.sharedDshWorkbenchCatalog(botId).catch(() => null);
        if (!active(token)) return;
        busy = false;
        if (!confirmed?.ok) {
          catalog = null;
          formState();
          accessStatus.textContent = tr('无法确认授权更新。请重试读取当前授权。', 'Could not confirm the change. Retry loading the current access.');
          retry.hidden = false;
          return;
        }
        const notice = confirmed.providerBotId === next
          ? (next ? '' : tr('已解除授权。', 'Access revoked.'))
          : tr('授权未按请求更改。已读取当前授权。', 'The requested change was not applied. Current access confirmed.');
        showCatalog(confirmed, token, notice);
      } finally {
        if (active(token) && busy) {
          busy = false;
          formState();
        }
      }
    }

    function applyReceipt(request, response) {
      const receipt = response?.receipt;
      if (!response?.ok || receipt?.botId !== request.provider || receipt.requestId !== request.id ||
          !['accepted', 'completed', 'canceled', 'failed', 'unknown'].includes(receipt.status)) {
        Object.assign(request, { status: 'unknown', result: undefined, code: undefined, resultOmitted: false });
      } else {
        Object.assign(request, { status: receipt.status, result: receipt.result, code: receipt.code, resultOmitted: receipt.resultOmitted });
      }
    }

    function showReceipt(token, request) {
      showRequest();
      if (request.code === 'DSH_WORKBENCH_STALE' && displayedRequest() === request) void loadView(token);
    }

    async function checkReceipt(token, request, remaining) {
      if (!active(token) || !isBound() || displayedRequest() !== request) return;
      clearTimeout(timer);
      const id = ++reading;
      const response = await bridge.sharedDshWorkbenchStatus(botId, request.id).catch(() => null);
      if (!active(token) || reading !== id || !isBound() ||
          (attempts.get(scope()) !== request && actionAttempts.get(actionKey(request.panelId, request.actionId)) !== request)) return;
      applyReceipt(request, response);
      showReceipt(token, request);
      if (request.status === 'accepted' && remaining > 0) timer = setTimeout(() => checkReceipt(token, request, remaining - 1), 600);
    }

    async function invoke() {
      const selected = currentChoice();
      if (run.disabled || !selected || !isBound() || !revision) return;
      let input;
      try {
        input = JSON.parse(args.value);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
      } catch (_) {
        showArgumentsError(tr('请输入有效的 JSON 对象。', 'Enter a valid JSON object.'));
        args.focus();
        return;
      }
      showArgumentsError();
      const requestScope = scope();
      const invToken = epoch;
      const request = { id: crypto.randomUUID(), status: 'submitting', provider: bound, panelId: selected.panel.id, actionId: selected.action.id };
      attempts.set(requestScope, request);
      actionAttempts.set(actionKey(request.panelId, request.actionId), request);
      if (attempts.size > 32) {
        const settled = [...attempts].find(([, item]) => !['submitting', 'accepted'].includes(item.status));
        if (settled) attempts.delete(settled[0]);
      }
      if (actionAttempts.size > 32) {
        const settled = [...actionAttempts].find(([, item]) => !['submitting', 'accepted', 'unknown'].includes(item.status));
        if (settled) actionAttempts.delete(settled[0]);
      }
      showRequest();
      const response = await bridge.sharedDshWorkbenchInvoke(botId, {
        requestId: request.id, workbenchRevision: revision, panelId: request.panelId, actionId: request.actionId, arguments: input,
      }).catch(() => null);
      if (attempts.get(requestScope) !== request) return;
      const rejected = response?.ok === false && ['CLI_BUSY', 'DSH2AGENT_SCOPE_DENIED'].includes(response.code);
      if (rejected) {
        request.status = 'rejected';
        request.code = response.code;
      } else applyReceipt(request, response);
      if (!active(invToken) || busy || !isBound() || scope() !== requestScope || displayedRequest() !== request) return;
      if (request.code === 'DSH2AGENT_SCOPE_DENIED') {
        bound = catalog = null;
        formState();
        showRequest();
        void loadCatalog(invalidate(), tr('工作台授权已失效。请求未受理。', 'Workbench access expired. The request was not accepted.'));
        return;
      }
      showReceipt(invToken, request);
      if (['accepted', 'unknown'].includes(request.status)) void checkReceipt(invToken, request, 40);
    }

    provider.addEventListener('change', () => {
      const token = invalidate();
      formState();
      accessStatus.textContent = isBound() ? tr('正在读取共享工作台。', 'Loading shared workbench.')
        : provider.value ? tr('保存授权后可使用这个工作台。', 'Grant access to use this workbench.') : '';
      void loadView(token);
    });
    action.addEventListener('change', showChoice);
    args.addEventListener('input', () => showArgumentsError());
    async function update(bot, visible) {
      const next = available && visible && bot && (!bot.executionLocation || bot.executionLocation === 'local') &&
        !bot.nodeHostId && !bot.workspaceInstanceId ? bot.id : null;
      section.hidden = !next;
      if (next === botId) return;
      const token = invalidate();
      botId = next;
      bound = catalog = null;
      busy = false;
      retry.hidden = true;
      actions.hidden = true;
      provider.replaceChildren();
      formState();
      showRequest();
      if (!next) return;
      await loadCatalog(token);
    }
    return { section, update };
  }
  function mount(options){
    var root=options.root,bridge=options.bridge,tr=options.tr;
    var current=null, visible=false, generation=0, report='', busy=false;
    function sanitizeErrorText(error,fallback){
      var raw=error&&typeof error==='object'&&error.message!=null?String(error.message):(typeof error==='string'?error:'');
      var cleaned=raw.replace(/^Error invoking remote method\s+['"][^'"]+['"]\s*:\s*/i,'').replace(/^Error:\s*/i,'').trim();
      if(!cleaned||/^[A-Z][A-Z0-9_]{2,}$/.test(cleaned))return fallback;
      if(/^BOT profile does not exist\.?$/i.test(cleaned)){
        return tr('当前 Bot 尚未初始化 DSH 工作台配置，首次对话或展开工作台后自动创建。','DSH workbench profile is not initialized for this Bot yet; it will be created automatically on first chat or workbench expansion.');
      }
      return cleaned;
    }
    function element(tag,text){
      var n=document.createElement(tag); if(text!==undefined)n.textContent=text; return n;
    }
    function button(text,id,action){
      var b=element('button',text); b.type='button'; b.className='btn'; b.id=id; b.addEventListener('click',action); return b;
    }
    function bindDisclosure(containerEl,bodyEl,toggleBtn,labels,onToggle){
      var isOpen=false;
      function sync(next,triggerCallback){
        var val=Boolean(next);
        isOpen=val;
        bodyEl.hidden=!val;
        toggleBtn.setAttribute('aria-expanded',String(val));
        if(labels&&labels.closed&&labels.open)toggleBtn.textContent=val?labels.open:labels.closed;
        if(triggerCallback&&typeof onToggle==='function')onToggle(val);
      }
      bodyEl.hidden=true;
      toggleBtn.setAttribute('aria-expanded','false');
      toggleBtn.addEventListener('click',function(){sync(!isOpen,true);});
      Object.defineProperty(containerEl,'open',{
        configurable:true,
        get:function(){return isOpen;},
        set:function(val){sync(val,true);}
      });
      return sync;
    }
    var workflows=element('section'), skills=element('section'), files=element('section'), localTool=element('section');
    workflows.className='ob-wb-sec'; skills.className='ob-wb-sec'; files.className='ob-wb-sec'; localTool.className='ob-wb-sec';
    var status=element('p',''), output=element('pre',''), skillList=element('ul');
    status.setAttribute('role','status');
    status.className='cfg-note'; output.className='bot-workbench-output'; output.hidden=true;
    var summarize=button(tr('生成工作摘要','Generate work summary'),'workbench-generate-summary',async function(){
      if(!current||!visible||busy||typeof bridge?.botWorkbenchSummary!=='function')return;
      var id=current.id, epoch=generation; busy=true; summarize.setAttribute('aria-disabled','true'); status.textContent='';
      try{
        var result=await bridge.botWorkbenchSummary(id);
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(result?.ok!==true||result.result?.bot?.id!==id||typeof result.result?.markdown!=='string')throw new Error();
        report=result.result.markdown; output.textContent=report; output.hidden=false; copy.hidden=false;
        status.textContent=tr('已生成工作摘要。','Work summary ready.');
      }catch(_){
        if(visible&&epoch===generation)status.textContent=tr('无法生成工作摘要，请重试。','Could not generate the summary. Try again.');
      }finally{
        if(epoch===generation){busy=false;summarize.setAttribute('aria-disabled','false');}
      }
    });
    summarize.className='ob-wb-tbtn is-primary';
    var copy=button(tr('复制摘要','Copy summary'),'workbench-copy-summary',async function(){
      if(!report||!visible)return;
      var epoch=generation;
      try{
        await navigator.clipboard.writeText(report);
        if(epoch===generation)status.textContent=tr('已复制摘要。','Summary copied.');
      }catch(_){
        if(epoch===generation)status.textContent=tr('复制不可用，可手动选取摘要。','Clipboard unavailable. You can select the summary text.');
      }
    });
    copy.className='ob-wb-tbtn';
    copy.hidden=true;
    var workflowsHead=element('div'); workflowsHead.className='ob-wb-sec-head';
    var workflowsHeadActions=element('div'); workflowsHeadActions.className='ob-wb-head-actions';
    workflowsHeadActions.append(copy,summarize);
    workflowsHead.append(element('h3',tr('工作流与验收','Workflows & review')),workflowsHeadActions);
    var modeText=element('p',''), revoke=button(tr('恢复问我','Return to Ask me'),'workbench-revoke-observe',async function(){
      if(!current||!visible||!grant||permissionBusy)return;
      var id=current.id, epoch=generation, previous=grant.id;
      permissionBusy=true;
      permissionRead++;
      revoke.disabled=true;
      try{
        var result=await bridge.workstationObservationMode({botId:id,mode:'ask',expectedGrantId:previous});
        if(epoch!==generation||!visible)return;
        if(result?.ok!==true||result.botId!==id)throw new Error();
        showMode(null); status.textContent=tr('已撤销工作站观察授权。','Workstation observation authorization revoked.');
      }catch(_){
        if(epoch===generation)status.textContent=tr('授权未更新，请重新打开工作台核对。','Authorization was not changed. Reopen the workbench to check.');
      }finally{
        if(epoch===generation){permissionBusy=false;revoke.disabled=false;}
      }
    });
    var permission=element('section'), grant=null, permissionRead=0, permissionTimer, permissionBusy=false;
    modeText.className='cfg-note';
    function showMode(next){
      clearTimeout(permissionTimer);
      grant=next||null; revoke.hidden=!grant; revoke.disabled=permissionBusy;
      modeText.textContent=grant
        ? (grant.needsReauthorization
          ? tr('范围或审核设置已变更，需要重新授权。','Scope or reviewer settings changed. Authorize again.')
          : (grant.mode==='autonomous'?tr('范围内自主','Autonomous within scope'):tr('Auto · HarvisBrain','Auto · HarvisBrain'))+' · '+grant.window+' · '+new Date(grant.expiresAt).toLocaleTimeString())
        : tr('问我。可从只读观察审批卡授予指定窗口 30 分钟。','Ask me. Grant 30 minutes for a specific window from its observation request.');
      if(grant)permissionTimer=setTimeout(refreshObservationPermission,Math.max(25,grant.expiresAt-Date.now()+25));
    }
    function refreshObservationPermission(botId){
      if(!visible||permission.hidden||permissionBusy||!current||(botId&&botId!==current.id))return;
      var id=current.id, epoch=generation, read=++permissionRead;
      function isCurrent(){return visible&&epoch===generation&&read===permissionRead&&current?.id===id;}
      function unavailable(){
        if(!isCurrent())return;
        showMode(null);modeText.textContent=tr('无法核对授权状态。','Could not verify authorization.');
      }
      bridge.workstationObservationMode({botId:id}).then(function(r){
        if(!isCurrent())return;
        if(r?.ok===true&&r.botId===id)showMode(r.grant);
        else unavailable();
      }).catch(unavailable);
    }
    var unsubscribePermission=bridge?.onWorkstationObservationModeChanged?.(event=>refreshObservationPermission(event?.botId));
    var unsubscribeConfig=bridge?.onConfigChanged?.(()=>refreshObservationPermission());
    var unsubscribeState=bridge?.onStateChanged?.(()=>refreshObservationPermission());
    permission.append(element('h3',tr('工作站观察权限','Workstation observation')),modeText,revoke);
    var acceptance=element('div'), select=element('select'), acceptanceStatus=element('p'), acceptanceHelp=element('p');
    acceptance.className='bot-workbench-acceptance-wrap';
    var acceptanceRow=element('div'); acceptanceRow.className='ob-wb-prop-row';
    var acceptanceRevision=null, acceptanceMode='off';
    var acceptanceLabel=element('label',tr('主动验收','Active acceptance')); acceptanceLabel.className='ob-wb-prop-label';
    select.id='workbench-active-acceptance';select.className='t ob-wb-compact-select';acceptanceLabel.htmlFor=select.id;
    acceptanceHelp.id='workbench-active-acceptance-help';acceptanceHelp.className='cfg-note ob-wb-subnote';acceptanceHelp.dataset.uiDetailNote='true';
    acceptanceHelp.textContent=tr('派单时可写验收标准。自动返工只用于本机文字任务，最多两次。','Add a check when delegating a task. Automatic repair is limited to two attempts on local text tasks.');
    acceptanceHelp.hidden=true;
    select.setAttribute('aria-describedby',acceptanceHelp.id);
    acceptanceStatus.className='cfg-note ob-wb-subnote';acceptanceStatus.setAttribute('role','status');
    [['off',tr('关闭','Off')],['feedback',tr('验收并给意见','Review and give feedback')],['repair',tr('验收并自动返工','Review and repair')]].forEach(function(pair){
      var option=element('option',pair[1]);option.value=pair[0];select.append(option);
    });
    acceptanceRow.append(acceptanceLabel,select);
    acceptance.append(acceptanceRow,acceptanceHelp,acceptanceStatus);
    async function acceptanceSetting(mode){
      if(!visible||!current||acceptance.hidden)return;
      var id=current.id,epoch=generation;
      select.disabled=true;
      if(mode!==undefined)acceptanceStatus.textContent='';
      try{
        var result=await bridge.botActiveAcceptance({botId:id,...(mode===undefined?{}:{mode:mode,expectedRevision:acceptanceRevision})});
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(!result?.ok)throw new Error();
        acceptanceMode=result.mode;acceptanceRevision=result.revision;select.value=result.mode;
        acceptanceHelp.hidden=result.mode==='off';
        if(mode!==undefined)acceptanceStatus.textContent=tr('已保存。','Saved.');
      }catch(_){
        if(visible&&epoch===generation){select.value=acceptanceMode;acceptanceStatus.textContent=tr('无法保存或读取设置，请重新打开工作台。','Could not load or save this setting. Reopen Workbench.');}
      }finally{if(visible&&epoch===generation)select.disabled=acceptanceRevision===null;}
    }
    select.addEventListener('change',function(){acceptanceHelp.hidden=select.value==='off';acceptanceSetting(select.value);});
    var saved=element('div'), savedHead=element('div'), savedCopy=element('div'), savedTitle=element('span',tr('交付草稿','Delivery drafts')), savedSub=element('span',tr('点击查看已保存草稿','View saved drafts')), savedToggle=button(tr('查看详情','Details'),'workbench-drafts-toggle',function(){}), savedBody=element('div'), savedList=element('ul'), savedPreview=element('pre'), savedStatus=element('p');
    saved.className='bot-workbench-drafts-row';
    savedHead.className='ob-wb-prop-row';
    savedCopy.className='ob-wb-prop-copy';
    savedTitle.className='ob-wb-prop-label';
    savedSub.className='ob-wb-prop-sub';
    savedSub.dataset.uiDetailNote='true';
    savedToggle.className='ob-wb-tbtn is-primary';
    savedBody.className='ob-wb-inline-drawer';
    savedPreview.className='bot-workbench-output';savedPreview.hidden=true;
    savedStatus.className='cfg-note';savedStatus.setAttribute('role','status');
    var savedHint=element('p',tr('试跑会重新执行一次并把结果留在本机。定时交付需要另行设置。','A trial runs the task again and saves the result locally. Scheduling is separate.'));
    savedHint.className='cfg-note';
    savedHint.dataset.uiDetailNote='true';
    savedCopy.append(savedTitle,savedSub);
    savedHead.append(savedCopy,savedToggle);
    savedBody.append(savedHint,savedList,savedStatus,savedPreview);
    saved.append(savedHead,savedBody);
    var draftRead=0;
    async function loadSavedDrafts(){
      if(!saved.open||!visible||!current)return;
      var id=current.id,epoch=generation,read=++draftRead;
      var isCurrent=function(){return visible&&saved.open&&generation===epoch&&current?.id===id&&read===draftRead;};
      savedList.replaceChildren();savedPreview.hidden=true;savedPreview.textContent='';savedStatus.textContent='';
      try{
        var result=await bridge.botWorkbenchDeliveryDrafts({botId:id});
        if(!isCurrent())return;
        if(!result?.ok)throw new Error();
        savedSub.textContent=tr('已保存 '+result.items.length+' 份草稿',result.items.length+' saved drafts');
        delete savedSub.dataset.uiDetailNote;
        if(!result.items.length)savedStatus.textContent=tr('还没有保存的交付草稿。','No saved delivery drafts yet.');
        result.items.forEach(function(row){
          var item=element('li',row.title+' ');
          var trial=element('button',row.canTrial?tr('试跑','Run trial'):tr('查看草稿','View draft'));
          var taskId=null, running=false, status=element('span');var requestId=null;
          var update=function(info){
            taskId=info?.taskId||null;running=info?.status==='running';
            trial.disabled=running||info?.status==='unknown';
            status.textContent=info?.status==='running'?tr('正在试跑','Trial running')
              :info?.status==='completed'?tr('试跑完成 · ','Trial complete · ')+info.file
              :info?.status==='failed'?tr('试跑未完成','Trial did not complete')
              :info?.status==='unknown'?tr('试跑结果待核对','Trial result needs verification'):'';
          };
          update(row.trial);
          var refresh=async function(){
            if(!isCurrent()||!taskId)return;
            var result=await bridge.botWorkbenchDeliveryDrafts({botId:id,workflowId:row.workflowId,action:'status'}).catch(function(){return null;});
            if(isCurrent()&&result?.ok){update(result.trial);if(!running&&result.trial?.status!=='unknown')requestId=null;}
          };
          item.refreshTrial=function(update){if(update?.task?.id===taskId)refresh();};
          trial.type='button';trial.className='ob-wb-tbtn is-primary';trial.addEventListener('click',async function(){
            if(!isCurrent()||trial.disabled)return;
            trial.disabled=true;
            try{
              if(!row.canTrial){
                var preview=await bridge.botWorkbenchDeliveryDrafts({botId:id,workflowId:row.workflowId});
                if(!isCurrent())return;
                if(!preview?.ok)throw new Error();
                savedPreview.hidden=false;savedPreview.textContent=preview.preview;return;
              }
              requestId=requestId||crypto.randomUUID();
              var result=await bridge.botWorkbenchDeliveryDrafts({botId:id,workflowId:row.workflowId,action:'trial',
                expectedRevision:row.revision,requestId:requestId});
              if(!isCurrent())return;
              if(!result?.ok){
                if(result?.acceptance?.status==='acceptance-unknown'){update({status:'unknown'});return;}
                throw new Error(result?.message);
              }
              update(result.trial);await refresh();
            }catch(error){if(isCurrent())savedStatus.textContent=error.message||tr('操作未确认，请核对任务。','Check the task to confirm the result.');}
            finally{if(isCurrent()&&!running&&status.textContent!==tr('试跑结果待核对','Trial result needs verification'))trial.disabled=false;}
          });
          item.append(trial,' ',status);savedList.append(item);
        });
      }catch(_){if(isCurrent())savedStatus.textContent=tr('无法读取交付草稿。','Could not load delivery drafts.');}
    }
    bindDisclosure(saved,savedBody,savedToggle,{closed:tr('查看详情','Details'),open:tr('收起','Hide')},function(opening){
      if(opening)void loadSavedDrafts();
    });
    var unsubscribeTask=bridge?.onTaskUpdate?.(event=>{for(var item of savedList.children)item.refreshTrial?.(event);});
    var sopBox=element('div'); sopBox.className='bot-workbench-sop-box'; sopBox.id='workbench-sop-box';
    var sopHeadRow=element('div'); sopHeadRow.className='ob-wb-prop-row';
    var sopCopy=element('div'); sopCopy.className='ob-wb-prop-copy';
    var sopHeading=element('span',tr('标准流程模板 (SOP)','Standard Operating Playbooks')); sopHeading.className='ob-wb-prop-label';
    var sopSub=element('span',tr('可从交付卡一键沉淀','Save from delivery cards')); sopSub.className='ob-wb-prop-sub'; sopSub.dataset.uiDetailNote='true';
    var sopToggle=button(tr('浏览模板','Browse SOPs'),'workbench-sop-toggle',function(){}); sopToggle.className='ob-wb-tbtn is-primary';
    var sopBody=element('div'); sopBody.className='ob-wb-inline-drawer';
    var sopList=element('div'); sopList.id='workbench-sop-list';
    var sopStatus=element('p',''); sopStatus.className='cfg-note'; sopStatus.setAttribute('role','status');
    sopCopy.append(sopHeading,sopSub);
    sopHeadRow.append(sopCopy,sopToggle);
    sopBody.append(sopList,sopStatus);
    sopBox.append(sopHeadRow,sopBody);
    bindDisclosure(sopBox,sopBody,sopToggle,{closed:tr('浏览模板','Browse SOPs'),open:tr('收起','Hide')});
    var sopRead=0, sopRevision=0;
    function formatSopPrompt(pb){
      var lines=[tr('请按标准流程「','Please follow the SOP "')+String(pb.title||'')+tr('」执行本轮任务：','":')];
      if(pb.rolePrompt)lines.push(tr('角色与要求：','Role & guidance: ')+String(pb.rolePrompt));
      lines.push(tr('步骤清单：','Steps:'));
      (Array.isArray(pb.steps)?pb.steps:[]).forEach(function(step,idx){lines.push((idx+1)+'. '+String(step));});
      if(pb.sourceDeliveryRef&&pb.sourceDeliveryRef.file)lines.push(tr('参考交付模板文件：','Reference artifact: ')+pb.sourceDeliveryRef.file);
      return lines.join('\n');
    }
    async function loadSopPlaybooks(){
      if(!current||!visible||typeof bridge?.sopPlaybooksList!=='function'){sopBox.hidden=true;return;}
      sopBox.hidden=false;
      var id=current.id, epoch=generation, seq=++sopRead;
      var isCurrent=function(){return visible&&epoch===generation&&seq===sopRead&&current?.id===id;};
      try{
        var res=await bridge.sopPlaybooksList({botId:id});
        if(!isCurrent())return;
        if(!res?.ok){sopStatus.textContent=res?.message||tr('无法读取标准流程。','Could not load SOP playbooks.');return;}
        sopRevision=Number(res.revision)||0;
        var items=Array.isArray(res.playbooks)?res.playbooks:[];
        sopSub.textContent=items.length
          ? tr('已保存 '+items.length+' 个模板',items.length+' saved templates')
          : tr('可从交付卡一键沉淀','Save from delivery cards');
        sopList.replaceChildren();
        sopStatus.textContent=items.length?'':tr('暂未保存标准流程，可在交付记录卡片点「存为标准流程」。','No SOP playbooks yet. Click "Save as SOP" on a delivery card.');
        items.forEach(function(pb){
          var card=element('div'); card.className='bot-workbench-sop-card'; card.dataset.sopId=pb.id;
          var head=element('div'); head.className='bot-workbench-sop-head';
          head.append(element('span',pb.title));
          var meta=element('div',tr((pb.steps?.length||0)+' 个步骤',''+(pb.steps?.length||0)+' steps')+(pb.sourceDeliveryRef?.file?(' · '+pb.sourceDeliveryRef.file):''));
          meta.className='bot-workbench-sop-meta';
          var actions=element('div'); actions.className='bot-workbench-sop-actions';
          var runBtn=element('button',tr('按此流程运行','Run this SOP')); runBtn.type='button'; runBtn.className='ob-wb-tbtn is-primary';
          runBtn.addEventListener('click',function(){
            if(!isCurrent())return;
            var promptText=formatSopPrompt(pb);
            if(typeof options.runPrompt==='function')options.runPrompt(promptText,pb);
            else sendPromptToCurrentChat(promptText);
          });
          var delBtn=element('button',tr('移除','Remove')); delBtn.type='button'; delBtn.className='ob-wb-tbtn';
          delBtn.addEventListener('click',async function(){
            var isBotCurrent=function(){return visible&&epoch===generation&&current?.id===id;};
            if(!isBotCurrent()||typeof bridge?.sopPlaybooksRemove!=='function')return;
            delBtn.disabled=true;
            try{
              var out=await bridge.sopPlaybooksRemove({id:pb.id,expectedRevision:sopRevision});
              if(!isBotCurrent())return;
              if(out?.ok)await loadSopPlaybooks();
              else sopStatus.textContent=sanitizeErrorText(out?.message,tr('移除未完成。','Could not remove SOP.'));
            }catch(error){
              if(isBotCurrent())sopStatus.textContent=sanitizeErrorText(error,tr('移除未完成。','Could not remove SOP.'));
            }finally{if(isBotCurrent())delBtn.disabled=false;}
          });
          actions.append(runBtn,delBtn);
          card.append(head,meta,actions);
          sopList.append(card);
        });
      }catch(_){if(isCurrent())sopStatus.textContent=tr('无法读取标准流程。','Could not load SOP playbooks.');}
    }
    var onSopUpdated=function(){if(visible&&current)void loadSopPlaybooks();};
    window.addEventListener('openbot:sop-updated',onSopUpdated);
    workflows.append(workflowsHead,acceptance,saved,sopBox,output);
    var skillSyncStatus=element('p',''); skillSyncStatus.className='cfg-note'; skillSyncStatus.setAttribute('role','status');
    var skillSyncForceBtn=button(tr('强制覆盖未受管变更','Force overwrite conflicts'),'workbench-sync-cli-skills-force',function(){runCanonicalSkillSync(true);});
    skillSyncForceBtn.hidden=true;
    var lastSkillSyncRoot='';
    async function runCanonicalSkillSync(force){
      if(!current||!visible||typeof bridge?.syncCanonicalSkills!=='function')return;
      syncSkillsBtn.disabled=true; skillSyncForceBtn.disabled=true;
      var id=current.id, epoch=generation;
      try{
        var res=await bridge.syncCanonicalSkills({botId:id,pick:!force&&!lastSkillSyncRoot,force:force===true,...(force&&lastSkillSyncRoot?{root:lastSkillSyncRoot}:{})});
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(res?.canceled){skillSyncStatus.textContent=tr('已取消选择技能目录。','Skill sync canceled.');moreToolsDetails.open=true;return;}
        if(res?.root)lastSkillSyncRoot=res.root;
        if(res?.ok){
          skillSyncForceBtn.hidden=true;
          skillSyncStatus.textContent=tr('已同步 '+((res.created?.length||0)+(res.updated?.length||0)+(res.overwritten?.length||0))+' 项到 .agents/.codex/.claude/.dsh（保持不变 '+(res.unchanged?.length||0)+' 项）。',
            'Synced '+((res.created?.length||0)+(res.updated?.length||0)+(res.overwritten?.length||0))+' item(s) to .agents/.codex/.claude/.dsh.');
        }else if(res?.code==='SKILL_SYNC_CONFLICT'){
          skillSyncForceBtn.hidden=false;
          moreToolsDetails.open=true;
          skillSyncStatus.textContent=tr('发现 '+(res.conflicts?.length||0)+' 个用户已修改或未受管目标文件，已安全跳过。','Skipped '+(res.conflicts?.length||0)+' modified/unmanaged target file(s).');
        }else{
          skillSyncForceBtn.hidden=true;
          moreToolsDetails.open=true;
          skillSyncStatus.textContent=sanitizeSkillError(res?.message,tr('同步技能到各 CLI 失败。','Canonical skill sync failed.'));
        }
      }catch(err){
        if(visible&&epoch===generation){
          moreToolsDetails.open=true;
          skillSyncStatus.textContent=sanitizeSkillError(err,tr('同步技能到各 CLI 失败。','Canonical skill sync failed.'));
        }
      }finally{
        if(epoch===generation){syncSkillsBtn.disabled=false;skillSyncForceBtn.disabled=false;}
      }
    }
    var syncSkillsBtn=button(tr('同步技能到各 CLI','Sync skills to CLIs'),'workbench-sync-cli-skills',function(){runCanonicalSkillSync(false);});
    syncSkillsBtn.className='ob-wb-tbtn is-primary';
    syncSkillsBtn.hidden=typeof bridge?.syncCanonicalSkills!=='function';
    var manageSkillsBtn=button(tr('管理…','Manage…'),'workbench-manage-skills',options.openSkills);
    manageSkillsBtn.className='ob-wb-tbtn is-primary';
    manageSkillsBtn.setAttribute('aria-label',tr('管理技能','Manage skills'));
    var addLocalSkillBtn=button(tr('+ 从本机库添加','+ Add from local'),'workbench-add-local-skill',function(){
      skillsPoolOpen=!skillsPoolOpen;
      addLocalSkillBtn.setAttribute('aria-expanded',String(skillsPoolOpen));
      renderSkillsPool();
      if(skillsPoolOpen&&!poolPicker.hidden)poolSearch.focus();
    });
    addLocalSkillBtn.className='ob-wb-tbtn is-primary bot-workbench-skill-add-btn';
    addLocalSkillBtn.setAttribute('aria-expanded','false');
    addLocalSkillBtn.hidden=true;
    var forgeSeq=0, forgeOpen=false, forgeBusy=false, forgeData=null, forgeError='', forgeStageDir='', forgeSelectedRole='', forgeIncludePersona=true, forgeCheckedSkills=Object.create(null), forgeEvoTab='funnel';
    var forgeReviewBtn=button(tr('bot-forge 升级','bot-forge sync'),'workbench-bot-forge-review',function(){
      forgeOpen=!forgeOpen;
      forgeReviewBtn.setAttribute('aria-expanded',String(forgeOpen));
      renderForgePanel();
      if(forgeOpen)void loadForgePreview({pick:false});
    });
    forgeReviewBtn.className='ob-wb-tbtn bot-workbench-forge-trigger-btn';
    forgeReviewBtn.setAttribute('aria-expanded','false');
    forgeReviewBtn.hidden=true;
    var skillsHead=element('div'), skillsHeadActions=element('div');
    skillsHead.className='bot-workbench-skills-head';
    skillsHeadActions.className='bot-workbench-skills-head-actions';
    skillsHeadActions.append(addLocalSkillBtn,forgeReviewBtn,manageSkillsBtn);
    skillsHead.append(element('h3',tr('手艺与工作台','Skills & workbench')),skillsHeadActions);
    var skillsStatusRow=element('div'), skillsStatus=element('p','');
    skillsStatusRow.className='bot-workbench-skills-status-row';
    skillsStatusRow.hidden=true;
    skillsStatus.className='cfg-note'; skillsStatus.setAttribute('role','status');
    var skillsRetryBtn=button(tr('重试','Retry'),'workbench-skills-retry',function(){if(current&&visible)void loadBotSkills();});
    skillsRetryBtn.hidden=true;
    skillsStatusRow.append(skillsStatus,skillsRetryBtn);

    var forgePanel=element('div'); forgePanel.className='bot-workbench-forge-panel'; forgePanel.hidden=true;
    var forgeToolbar=element('div'); forgeToolbar.className='bot-workbench-forge-toolbar';
    var forgeTitle=element('span',tr('bot-forge 增量升级审查','bot-forge Sync Review')); forgeTitle.className='bot-workbench-forge-title';
    var forgeToolbarActions=element('div'); forgeToolbarActions.className='bot-workbench-forge-toolbar-actions';
    var forgePickBtn=button(tr('选择暂存目录…','Pick folder…'),'workbench-bot-forge-pick',function(){void loadForgePreview({pick:true});});
    forgePickBtn.className='btn bot-workbench-forge-mini-btn';
    var forgeRefreshBtn=button(tr('只读刷新','Refresh'),'workbench-bot-forge-refresh',function(){void loadForgePreview({pick:false});});
    forgeRefreshBtn.className='btn bot-workbench-forge-mini-btn';
    var forgeCloseBtn=button(tr('关闭','Close'),'workbench-bot-forge-close',function(){
      forgeOpen=false;
      forgeReviewBtn.setAttribute('aria-expanded','false');
      renderForgePanel();
    });
    forgeCloseBtn.className='btn bot-workbench-forge-mini-btn';
    forgeToolbarActions.append(forgePickBtn,forgeRefreshBtn,forgeCloseBtn);
    forgeToolbar.append(forgeTitle,forgeToolbarActions);
    var forgeStatus=element('p',''); forgeStatus.className='bot-workbench-forge-status'; forgeStatus.setAttribute('role','status');
    var forgeBody=element('div'); forgeBody.className='bot-workbench-forge-body';
    forgePanel.append(forgeToolbar,forgeStatus,forgeBody);
    var poolPicker=element('div'); poolPicker.className='bot-workbench-skill-pool-picker'; poolPicker.hidden=true;
    var poolSearch=document.createElement('input');
    poolSearch.type='search';
    poolSearch.id='workbench-skill-pool-search';
    poolSearch.className='bot-workbench-skill-pool-search';
    poolSearch.placeholder=tr('搜索本机技能库…','Search local skill library…');
    poolSearch.setAttribute('aria-label',tr('搜索本机技能库','Search local skill library'));
    poolSearch.addEventListener('input',function(){skillsPoolFilter=poolSearch.value;renderSkillsPool();});
    var poolList=element('ul'); poolList.className='bot-workbench-skill-list bot-workbench-skill-pool-list';
    poolPicker.append(poolSearch,poolList);
    skillList.className='bot-workbench-skill-list';
    var nativeDetails=element('div'); nativeDetails.className='bot-workbench-skill-native-details';
    var nativeHeadRow=element('div'); nativeHeadRow.className='ob-wb-prop-row';
    var nativeSummary=element('span',tr('底层引擎原生（只读）','Native engine skills (read-only)')); nativeSummary.className='ob-wb-prop-label';
    var nativeToggle=button(tr('查看详情','Details'),'workbench-native-skills-toggle',function(){}); nativeToggle.className='ob-wb-tbtn is-primary';
    var nativeBody=element('div'); nativeBody.className='ob-wb-inline-drawer';
    var nativeNote=element('p',tr('来自本机 CLI 全局目录，只读展示，不会自动修改。','Read-only from local CLI directories; never auto-modified.'));
    nativeNote.className='bot-workbench-skill-native-note';
    nativeNote.dataset.uiDetailNote='true';
    var nativeList=element('ul'); nativeList.className='bot-workbench-skill-list bot-workbench-skill-native-list';
    nativeHeadRow.append(nativeSummary,nativeToggle);
    nativeBody.append(nativeNote,nativeList);
    nativeDetails.append(nativeHeadRow,nativeBody);
    bindDisclosure(nativeDetails,nativeBody,nativeToggle,{closed:tr('查看详情','Details'),open:tr('收起','Hide')});
    nativeDetails.hidden=true;
    var moreToolsDetails=element('div'); moreToolsDetails.className='bot-workbench-skills-more';
    var moreToolsHeadRow=element('div'); moreToolsHeadRow.className='ob-wb-prop-row';
    var moreToolsCopy=element('div'); moreToolsCopy.className='ob-wb-prop-copy';
    var moreToolsSummary=element('span',tr('已启用手艺与 CLI 同步','Skills & CLI sync')); moreToolsSummary.className='ob-wb-prop-label';
    var moreToolsCount=element('span',tr('0 项','0 items')); moreToolsCount.className='ob-wb-prop-sub';
    var moreToolsToggle=button(tr('管理','Manage'),'workbench-more-tools-toggle',function(){}); moreToolsToggle.className='ob-wb-tbtn is-primary';
    var moreToolsBody=element('div'); moreToolsBody.className='ob-wb-inline-drawer';
    var skillsActions=element('div'); skillsActions.className='bot-workbench-skills-actions';
    skillsActions.append(syncSkillsBtn,skillSyncForceBtn);
    moreToolsCopy.append(moreToolsSummary,moreToolsCount);
    moreToolsHeadRow.append(moreToolsCopy,moreToolsToggle);
    moreToolsBody.append(skillsActions,skillSyncStatus);
    moreToolsDetails.append(moreToolsHeadRow,moreToolsBody);
    bindDisclosure(moreToolsDetails,moreToolsBody,moreToolsToggle,{closed:tr('管理','Manage'),open:tr('收起','Hide')});
    moreToolsDetails.hidden=typeof bridge?.syncCanonicalSkills!=='function';
    skills.append(skillsHead,skillsStatusRow,forgePanel,poolPicker,skillList,moreToolsDetails,nativeDetails);
    var skillsSeq=0, skillsBusy=false, skillsData=null, skillsError='', skillsPoolOpen=false, skillsPoolFilter='', skillsFingerprint='';
    function formatCompactBytes(bytes){
      var n=Number(bytes)||0;
      if(n>=1024*1024*1024)return (n/(1024*1024*1024)).toFixed(1)+' GB';
      if(n>=1024*1024)return (n/(1024*1024)).toFixed(1)+' MB';
      if(n>=1024)return (n/1024).toFixed(1)+' KB';
      return Math.max(0,Math.round(n))+' B';
    }
    function renderForgeEvolution(evo){
      if(!evo||!evo.available)return null;
      var box=element('section');
      box.className='bot-workbench-forge-evo';
      box.setAttribute('data-testid','bot-forge-evolution');

      var head=element('div'); head.className='bot-workbench-forge-evo-head';
      var titleEl=element('span',tr('会话 → Bot 进化蒸馏','Session -> Bot Evolution'));
      titleEl.className='bot-workbench-forge-evo-title';
      var tabs=element('div'); tabs.className='bot-workbench-forge-evo-tabs'; tabs.setAttribute('role','tablist');
      var evoTabsDef=[
        {id:'funnel',zh:'漏斗',en:'Funnel'},
        {id:'trace',zh:'溯源',en:'Trace'},
        {id:'bench',zh:'评测',en:'Eval'}
      ];
      evoTabsDef.forEach(function(def,idx){
        var btn=element('button',tr(def.zh,def.en));
        btn.type='button';
        btn.id='bot-forge-evo-tab-'+def.id;
        btn.className='btn bot-workbench-forge-evo-tab';
        btn.setAttribute('role','tab');
        btn.setAttribute('aria-controls','bot-forge-evo-panel');
        btn.setAttribute('data-forge-evo-tab',def.id);
        var active=forgeEvoTab===def.id;
        btn.setAttribute('aria-selected',String(active));
        btn.tabIndex=active?0:-1;
        if(active)btn.classList.add('is-active');
        btn.addEventListener('click',function(){
          if(forgeEvoTab===def.id)return;
          forgeEvoTab=def.id;
          renderForgePanel();
        });
        btn.addEventListener('keydown',function(ev){
          var nextIdx=-1;
          if(ev.key==='ArrowRight')nextIdx=(idx+1)%evoTabsDef.length;
          else if(ev.key==='ArrowLeft')nextIdx=(idx-1+evoTabsDef.length)%evoTabsDef.length;
          else if(ev.key==='Home')nextIdx=0;
          else if(ev.key==='End')nextIdx=evoTabsDef.length-1;
          if(nextIdx<0)return;
          ev.preventDefault();
          var nextId=evoTabsDef[nextIdx].id;
          forgeEvoTab=nextId;
          renderForgePanel();
          var nextBtn=forgePanel.querySelector('#bot-forge-evo-tab-'+nextId);
          if(nextBtn&&typeof nextBtn.focus==='function')nextBtn.focus();
        });
        tabs.append(btn);
      });
      head.append(titleEl,tabs);
      box.append(head);

      var panelBody=element('div');
      panelBody.id='bot-forge-evo-panel';
      panelBody.className='bot-workbench-forge-evo-body';
      panelBody.setAttribute('role','tabpanel');
      panelBody.setAttribute('aria-labelledby','bot-forge-evo-tab-'+forgeEvoTab);

      if(forgeEvoTab==='trace'){
        var rt=evo.roleTrace;
        if(!rt){
          var noRole=element('p',tr('当前尚未匹配角色，请在上方「映射角色」选择具体角色查看规则溯源。','Select a staged role above to inspect rule provenance.'));
          noRole.className='bot-workbench-forge-empty-inline';
          panelBody.append(noRole);
        }else{
          var rCount=Array.isArray(rt.rules)?rt.rules.length:0;
          var sCount=Array.isArray(rt.skills)?rt.skills.length:0;
          var subHead=element('div',rt.roleName+' · '+rCount+' '+tr('条规则','rules')+' / '+sCount+' '+tr('项技能','skills'));
          subHead.className='bot-workbench-forge-evo-sub';
          panelBody.append(subHead);
          if(!rCount){
            var noRules=element('p',tr('该角色当前没有新增规则溯源条目。','No rule delta provenance entries for this role.'));
            noRules.className='bot-workbench-forge-empty-inline';
            panelBody.append(noRules);
          }else{
            var traceList=element('div'); traceList.className='bot-workbench-forge-evo-trace-list';
            rt.rules.forEach(function(rule){
              var card=element('div'); card.className='bot-workbench-forge-evo-trace-item';
              var top=element('div'); top.className='bot-workbench-forge-evo-trace-top';
              var ruleTxt=element('div',rule.text||rule.id); ruleTxt.className='bot-workbench-forge-evo-trace-rule';
              top.append(ruleTxt);
              if(rule.confidence!=null&&Number.isFinite(Number(rule.confidence))){
                var conf=element('span',Math.round(Number(rule.confidence)*100)+'%');
                conf.className='bot-workbench-forge-evo-pill';
                top.append(conf);
              }
              card.append(top);
              (Array.isArray(rule.evidence)?rule.evidence:[]).forEach(function(ev){
                var refWrap=element('div'); refWrap.className='bot-workbench-forge-evo-ev';
                var refMeta=element('div',[
                  ev.sourceAgent||'session',
                  ev.sessionId||'-',
                  ev.lineRef!=null?('L'+ev.lineRef):'',
                  ev.signalType||''
                ].filter(Boolean).join(' · '));
                refMeta.className='bot-workbench-forge-evo-ev-meta';
                refWrap.append(refMeta);
                if(ev.excerpt){
                  var excerpt=element('div',ev.excerpt);
                  excerpt.className='bot-workbench-forge-evo-ev-excerpt';
                  refWrap.append(excerpt);
                }
                card.append(refWrap);
              });
              traceList.append(card);
            });
            panelBody.append(traceList);
          }
          if(sCount){
            var skLine=element('div',tr('关联技能：','Linked skills: ')+rt.skills.map(function(sk){
              return sk.name+(sk.evidenceCount?(' ('+sk.evidenceCount+')'):'');
            }).join('、'));
            skLine.className='bot-workbench-forge-evo-foot';
            panelBody.append(skLine);
          }
        }
      }else if(forgeEvoTab==='bench'){
        var bm=evo.benchmark;
        if(!bm||!Array.isArray(bm.arms)||!bm.arms.length){
          var noBm=element('p',tr('暂无闭环基准对比报告。','No closed-loop benchmark summary found.'));
          noBm.className='bot-workbench-forge-empty-inline';
          panelBody.append(noBm);
        }else{
          var firstArm=bm.arms[0];
          var lastArm=bm.arms[bm.arms.length-1];
          var delta=(bm.arms.length>=2)?Math.round((Number(lastArm.avgScore)-Number(firstArm.avgScore))*10)/10:0;
          var bmHead=element('div'); bmHead.className='bot-workbench-forge-evo-bench-head';
          bmHead.append(element('span',bm.suiteId||tr('闭环基准测试','Closed-loop Eval')));
          if(bm.arms.length>=2){
            var dBadge=element('span',(delta>=0?'+':'')+delta+tr(' 分',' pts'));
            dBadge.className='bot-workbench-forge-evo-pill is-accent';
            bmHead.append(dBadge);
          }
          panelBody.append(bmHead);

          var benchList=element('div'); benchList.className='bot-workbench-forge-evo-bench-list';
          bm.arms.forEach(function(arm,idx){
            var row=element('div'); row.className='bot-workbench-forge-evo-bench-row';
            var rowTop=element('div'); rowTop.className='bot-workbench-forge-evo-bench-top';
            rowTop.append(element('span',(arm.name?arm.name+' · ':'')+(arm.label||'')));
            var scoreText=arm.avgScore+'/100';
            if(arm.checksTotal>0)scoreText+=' ('+arm.checksPassed+'/'+arm.checksTotal+')';
            var scoreEl=element('span',scoreText); scoreEl.className='bot-workbench-forge-evo-num';
            rowTop.append(scoreEl);
            var track=element('div'); track.className='bot-workbench-forge-evo-bar';
            var fill=element('div');
            fill.className='bot-workbench-forge-evo-bar-fill'+(idx===bm.arms.length-1?' is-best':'');
            fill.style.width=Math.max(4,Math.min(100,Math.round(Number(arm.avgScore)||0)))+'%';
            track.append(fill);
            row.append(rowTop,track);
            benchList.append(row);
          });
          panelBody.append(benchList);
          if(bm.harnessV2){
            var hv=bm.harnessV2;
            var hvNote=element('div',tr('当前编织基座 v'+hv.version+'：'+hv.activePersona+' 人设 · '+hv.activeRules+' 规则 · '+hv.activeSkills+' 技能',
              'Harness v'+hv.version+': '+hv.activePersona+' persona, '+hv.activeRules+' rules, '+hv.activeSkills+' skills'));
            hvNote.className='bot-workbench-forge-evo-foot';
            panelBody.append(hvNote);
          }
        }
      }else{
        var stages=[];
        var f=evo.funnel;
        if(f){
          var srcParts=Object.entries(f.bySource||{}).map(function(kv){return kv[0]+' '+kv[1];}).join(' / ');
          stages.push({
            label:tr('L0 原始会话','L0 Raw'),
            val:f.sessionCount+tr(' 会话 · ',' sessions · ')+formatCompactBytes(f.totalRawBytes),
            sub:srcParts||tr('多源交互记录','Multi-source transcripts'),
            pct:100
          });
          stages.push({
            label:tr('L1 结构精炼','L1 Refined'),
            val:formatCompactBytes(f.totalL1Bytes)+' · -'+f.overallL1ReductionPct+'%',
            sub:tr('脱敏 '+f.totalSecretsRedacted+' 处 · ~'+Number(f.totalEstL1Tokens||0).toLocaleString()+' tok',
              'Redacted '+f.totalSecretsRedacted+' · ~'+Number(f.totalEstL1Tokens||0).toLocaleString()+' tok'),
            pct:68
          });
          stages.push({
            label:tr('L2 摘要向量','L2 Digest'),
            val:formatCompactBytes(f.totalL2Bytes)+' · -'+f.overallL2ReductionPct+'%',
            sub:'~'+Number(f.totalEstL2Tokens||0).toLocaleString()+' tok',
            pct:44
          });
        }else{
          stages.push({
            label:tr('L0-L2 精炼','L0-L2 Refine'),
            val:tr('仅局部产物','Partial'),
            sub:tr('未发现 refined/index.json','refined/index.json absent'),
            pct:50
          });
        }
        var evSum=evo.evidenceSummary;
        if(evSum){
          var sigMap={explicit_correction:tr('纠偏','fix'),standing_rule:tr('规范','rule'),friction_loop:tr('摩擦','loop')};
          var sigText=Object.entries(evSum.bySignalType||{}).map(function(kv){
            return (sigMap[kv[0]]||kv[0])+' '+kv[1];
          }).join(' · ');
          stages.push({
            label:tr('证据原子提纯','Evidence Atoms'),
            val:evSum.totalAtoms+tr(' 条',' atoms'),
            sub:sigText||tr('高频纠偏与 standing rules','Corrections & standing rules'),
            pct:30
          });
        }
        var roleCount=Array.isArray(forgeData?.availableRoles)?forgeData.availableRoles.length:(evo.roleTrace?1:0);
        var gov=evo.governance;
        stages.push({
          label:tr('角色规则与技能','Role Patch'),
          val:roleCount+tr(' 角色',' roles'),
          sub:gov?.hasSnapshot
            ? tr((gov.modeOctal||'0600')+' 原子快照已就绪',(gov.modeOctal||'0600')+' snapshot ready')
            : tr('合入时生成 0600 原子快照','Creates 0600 snapshot on apply'),
          pct:20
        });

        var list=element('div'); list.className='bot-workbench-forge-evo-stages';
        stages.forEach(function(st){
          var item=element('div'); item.className='bot-workbench-forge-evo-stage';
          var top=element('div'); top.className='bot-workbench-forge-evo-stage-top';
          top.append(element('span',st.label));
          var valEl=element('span',st.val); valEl.className='bot-workbench-forge-evo-num';
          top.append(valEl);
          var track=element('div'); track.className='bot-workbench-forge-evo-bar';
          var fill=element('div'); fill.className='bot-workbench-forge-evo-bar-fill';
          fill.style.width=st.pct+'%';
          track.append(fill);
          var sub=element('div',st.sub); sub.className='bot-workbench-forge-evo-stage-sub';
          item.append(top,track,sub);
          list.append(item);
        });
        panelBody.append(list);
        if(evo.runId){
          var foot=element('div',tr('产物批次：','Run: ')+evo.runId);
          foot.className='bot-workbench-forge-evo-foot';
          panelBody.append(foot);
        }
      }

      box.append(panelBody);
      return box;
    }

    function renderForgePanel(){
      var canReview=Boolean(current&&isPersonalLocalBot(current)&&typeof bridge?.previewBotForgeSync==='function');
      forgeReviewBtn.hidden=!canReview;
      forgeReviewBtn.setAttribute('aria-expanded',String(canReview&&forgeOpen));
      forgePanel.hidden=!(canReview&&forgeOpen);
      if(forgePanel.hidden)return;
      forgePickBtn.disabled=forgeBusy;
      forgeRefreshBtn.disabled=forgeBusy;
      forgeBody.replaceChildren();
      if(forgeBusy&&!forgeData){
        forgeStatus.textContent=tr('正在只读读取暂存升级清单…','Reading staged bot-forge upgrades…');
        return;
      }
      if(forgeError){
        forgeStatus.textContent=forgeError;
      }else if(forgeData&&!forgeData.found){
        forgeStatus.textContent=forgeData.reason==='NO_STAGE_DIR'
          ? tr('未发现默认暂存目录，请点「选择暂存目录…」或先运行 bot-forge sync-botstudio。','No default stage folder found. Pick a folder or run bot-forge sync-botstudio.')
          : tr('当前暂存目录未自动匹配到此 Bot，可从下方选择角色或切换目录。','No automatic role match for this Bot in the stage folder.');
      }else if(forgeData&&forgeData.found){
        forgeStatus.textContent=tr('已加载暂存角色：','Loaded staged role: ')+forgeData.roleName+' ('+forgeData.roleId+')';
      }
      if(!forgeData)return;

      if(Array.isArray(forgeData.availableRoles)&&forgeData.availableRoles.length){
        var roleRow=element('div'); roleRow.className='bot-workbench-forge-role-row';
        var roleLabel=element('label',tr('映射角色','Staged role')); roleLabel.className='bot-workbench-forge-label';
        var roleSel=document.createElement('select'); roleSel.className='bot-workbench-forge-select';
        roleSel.setAttribute('aria-label',tr('选择映射角色','Select staged role'));
        var optAuto=document.createElement('option'); optAuto.value=''; optAuto.textContent=tr('按当前 Bot 自动匹配','Auto match for Bot');
        roleSel.append(optAuto);
        forgeData.availableRoles.forEach(function(r){
          var o=document.createElement('option'); o.value=r.roleId; o.textContent=r.roleName+' ('+r.roleId+')';
          roleSel.append(o);
        });
        roleSel.value=forgeSelectedRole||(forgeData.found?forgeData.roleId:'');
        roleSel.disabled=forgeBusy;
        roleSel.addEventListener('change',function(){
          forgeSelectedRole=roleSel.value;
          void loadForgePreview({pick:false});
        });
        roleRow.append(roleLabel,roleSel);
        forgeBody.append(roleRow);
      }

      var evoNode=renderForgeEvolution(forgeData.evolution);
      if(evoNode)forgeBody.append(evoNode);

      if(!forgeData.found){
        var hintCard=element('div'); hintCard.className='bot-workbench-forge-empty';
        hintCard.append(element('p',tr('可用命令生成暂存补丁：node bin/bot-forge.js sync-botstudio --harness-dir <dir> --bots-json <bots.json> --stage-dir <out>','Run: node bin/bot-forge.js sync-botstudio --harness-dir <dir> --bots-json <bots.json> --stage-dir <out>')));
        if(forgeData.hasRollbackSnapshot&&typeof bridge?.rollbackBotForgeSync==='function'){
          var soloRb=button(tr('回退上次升级','Rollback last sync'),'workbench-bot-forge-rollback',function(){void executeForgeRollback();});
          soloRb.className='btn bot-workbench-forge-btn';
          soloRb.disabled=forgeBusy;
          hintCard.append(soloRb);
        }
        forgeBody.append(hintCard);
        return;
      }

      if(forgeData.mcpCapabilitySummary){
        var capNote=element('p',tr('MCP 调用路由：','MCP Routing: ')+forgeData.mcpCapabilitySummary);
        capNote.className='bot-workbench-forge-cap';
        forgeBody.append(capNote);
      }

      var personaCard=element('div'); personaCard.className='bot-workbench-forge-card';
      var personaToggleRow=element('label'); personaToggleRow.className='bot-workbench-forge-check-row';
      var personaCb=document.createElement('input'); personaCb.type='checkbox';
      personaCb.checked=forgeIncludePersona;
      personaCb.disabled=forgeBusy;
      personaCb.setAttribute('data-testid','bot-forge-include-persona');
      personaCb.addEventListener('change',function(){forgeIncludePersona=personaCb.checked;updateForgeApplyState();});
      var personaText=element('span',tr('合入人设与规则增量（'+forgeData.persona.beforeLength+' -> '+forgeData.persona.afterLength+' / '+forgeData.persona.maxChars+' 字符）',
        'Merge persona & rule delta ('+forgeData.persona.beforeLength+' -> '+forgeData.persona.afterLength+' / '+forgeData.persona.maxChars+' chars)'));
      personaToggleRow.append(personaCb,personaText);
      personaCard.append(personaToggleRow);
      if(forgeData.persona.blockPreview){
        var diffDetails=document.createElement('div'); diffDetails.className='bot-workbench-forge-diff-details';
        var diffSum=button(tr('查看人设增量原文预览','Preview persona delta text'),'workbench-forge-diff-toggle',function(){});
        diffSum.className='ob-wb-tbtn is-primary';
        var diffPre=element('pre',forgeData.persona.blockPreview); diffPre.className='bot-workbench-forge-diff-pre';
        diffDetails.append(diffSum,diffPre);
        bindDisclosure(diffDetails,diffPre,diffSum,{closed:tr('查看人设增量原文预览','Preview persona delta text'),open:tr('收起预览','Hide preview')});
        personaCard.append(diffDetails);
      }
      forgeBody.append(personaCard);

      var skillsCard=element('div'); skillsCard.className='bot-workbench-forge-card';
      skillsCard.append(element('div',tr('技能增量清单（','Skill delta list (')+(forgeData.skills?.length||0)+')'));
      skillsCard.lastChild.className='bot-workbench-forge-card-title';
      if(!forgeData.skills||!forgeData.skills.length){
        var noSk=element('p',tr('当前角色无新增或待更新技能。','No skill additions or updates for this role.'));
        noSk.className='bot-workbench-forge-empty-inline';
        skillsCard.append(noSk);
      }else{
        var skUl=element('ul'); skUl.className='bot-workbench-forge-skill-list';
        forgeData.skills.forEach(function(sk){
          var li=element('li'); li.className='bot-workbench-forge-skill-row';
          var label=element('label'); label.className='bot-workbench-forge-check-row';
          var cb=document.createElement('input'); cb.type='checkbox';
          cb.checked=forgeCheckedSkills[sk.id]!==false;
          cb.disabled=forgeBusy;
          cb.setAttribute('data-forge-skill-id',sk.id);
          cb.addEventListener('change',function(){
            forgeCheckedSkills[sk.id]=cb.checked;
            updateForgeApplyState();
          });
          var meta=element('div'); meta.className='bot-workbench-forge-skill-meta';
          var top=element('div'); top.className='bot-workbench-forge-skill-top';
          var nm=element('span',sk.name); nm.className='bot-workbench-forge-skill-name';
          var stLabel=sk.status==='new'?tr('新增','New'):(sk.status==='update'?tr('更新','Update'):tr('未变','Same'));
          var stBadge=createSkillBadge(stLabel,sk.status==='new'?'is-bot':'');
          top.append(nm,stBadge);
          meta.append(top);
          if(sk.desc){
            var ds=element('p',sk.desc); ds.className='bot-workbench-forge-skill-desc';
            meta.append(ds);
          }
          label.append(cb,meta);
          li.append(label);
          skUl.append(li);
        });
        skillsCard.append(skUl);
      }
      forgeBody.append(skillsCard);

      var footer=element('div'); footer.className='bot-workbench-forge-footer';
      var applyBtn=button(tr('确认合入勾选升级','Confirm & apply selected'),'workbench-bot-forge-apply',function(){void executeForgeApply();});
      applyBtn.className='btn bot-workbench-forge-apply-btn';
      var updateForgeApplyState=function(){
        var chosenSkills=(forgeData.skills||[]).filter(function(s){return forgeCheckedSkills[s.id]!==false;});
        applyBtn.disabled=forgeBusy||typeof bridge?.applyBotForgeSync!=='function'||(!forgeIncludePersona&&chosenSkills.length===0);
      };
      updateForgeApplyState();
      footer.append(applyBtn);
      if(forgeData.hasRollbackSnapshot&&typeof bridge?.rollbackBotForgeSync==='function'){
        var rbBtn=button(tr('回退上次升级','Rollback last sync'),'workbench-bot-forge-rollback',function(){void executeForgeRollback();});
        rbBtn.className='btn bot-workbench-forge-btn';
        rbBtn.disabled=forgeBusy;
        footer.append(rbBtn);
      }
      forgeBody.append(footer);
    }
    async function loadForgePreview(opts){
      if(!current||!visible||typeof bridge?.previewBotForgeSync!=='function')return;
      var id=current.id, epoch=generation, seq=++forgeSeq;
      forgeBusy=true; forgeError=''; renderForgePanel();
      try{
        var res=await bridge.previewBotForgeSync({
          botId:id,
          stageDir:forgeStageDir,
          pick:Boolean(opts&&opts.pick),
          roleIdOverride:forgeSelectedRole
        });
        if(!visible||epoch!==generation||seq!==forgeSeq||current?.id!==id)return;
        if(res?.canceled){forgeBusy=false;renderForgePanel();return;}
        if(!res||res.ok===false){
          forgeError=sanitizeSkillError(res?.message,tr('读取暂存升级预览失败。','Could not load staged preview.'));
          return;
        }
        forgeData=res;
        if(res.stageDir)forgeStageDir=res.stageDir;
        forgeCheckedSkills=Object.create(null);
        (res.skills||[]).forEach(function(sk){forgeCheckedSkills[sk.id]=sk.status!=='unchanged';});
        if(res.skills&&res.skills.length&&Object.values(forgeCheckedSkills).every(function(v){return !v;})){
          res.skills.forEach(function(sk){forgeCheckedSkills[sk.id]=true;});
        }
      }catch(err){
        if(visible&&epoch===generation&&seq===forgeSeq&&current?.id===id){
          forgeError=sanitizeSkillError(err,tr('读取暂存升级预览失败。','Could not load staged preview.'));
        }
      }finally{
        if(epoch===generation&&seq===forgeSeq){forgeBusy=false;renderForgePanel();}
      }
    }
    async function executeForgeApply(){
      if(!current||!visible||forgeBusy||!forgeData?.found||typeof bridge?.applyBotForgeSync!=='function')return;
      var id=current.id, epoch=generation, seq=++forgeSeq, targetBot=current;
      var selectedSkillIds=(forgeData.skills||[]).filter(function(s){return forgeCheckedSkills[s.id]!==false;}).map(function(s){return s.id;});
      forgeBusy=true; forgeError=''; renderForgePanel();
      try{
        var res=await bridge.applyBotForgeSync({
          botId:id,
          stageDir:forgeStageDir,
          roleIdOverride:forgeSelectedRole||forgeData.roleId,
          includePersona:forgeIncludePersona,
          selectedSkillIds:selectedSkillIds
        });
        if(!visible||epoch!==generation||seq!==forgeSeq||current?.id!==id)return;
        if(!res||res.ok===false){
          forgeError=sanitizeSkillError(res?.message,tr('合入 bot-forge 升级失败。','Could not apply staged upgrades.'));
          return;
        }
        if(res.preview)forgeData=res.preview;
        if(res.skillsSnapshot?.layers){
          skillsData=normalizeSkillsSnapshot(res.skillsSnapshot,targetBot);
          renderSkillsSection();
          window.dispatchEvent(new CustomEvent('openbot:bot-skills-changed',{detail:{botId:id,data:res.skillsSnapshot,source:'workbench'}}));
        }else{
          void loadBotSkills();
        }
        forgeError=tr('已合入升级并保存回退快照（新增 '+((res.summary?.addedSkillsCount)||0)+' 个技能）。','Applied upgrades with rollback snapshot saved.');
      }catch(err){
        if(visible&&epoch===generation&&seq===forgeSeq&&current?.id===id){
          forgeError=sanitizeSkillError(err,tr('合入 bot-forge 升级失败。','Could not apply staged upgrades.'));
        }
      }finally{
        if(epoch===generation&&seq===forgeSeq){forgeBusy=false;renderForgePanel();}
      }
    }
    async function executeForgeRollback(){
      if(!current||!visible||forgeBusy||typeof bridge?.rollbackBotForgeSync!=='function')return;
      var id=current.id, epoch=generation, seq=++forgeSeq, targetBot=current;
      forgeBusy=true; forgeError=''; renderForgePanel();
      try{
        var res=await bridge.rollbackBotForgeSync({
          botId:id,
          stageDir:forgeStageDir,
          roleIdOverride:forgeSelectedRole
        });
        if(!visible||epoch!==generation||seq!==forgeSeq||current?.id!==id)return;
        if(!res||res.ok===false){
          forgeError=sanitizeSkillError(res?.message,tr('回退 bot-forge 升级失败。','Could not rollback upgrades.'));
          return;
        }
        if(res.preview)forgeData=res.preview;
        if(res.skillsSnapshot?.layers){
          skillsData=normalizeSkillsSnapshot(res.skillsSnapshot,targetBot);
          renderSkillsSection();
          window.dispatchEvent(new CustomEvent('openbot:bot-skills-changed',{detail:{botId:id,data:res.skillsSnapshot,source:'workbench'}}));
        }else{
          void loadBotSkills();
        }
        forgeError=tr('已恢复到本次升级前的 Bot 人设与技能配置。','Restored Bot persona and skills to pre-sync snapshot.');
      }catch(err){
        if(visible&&epoch===generation&&seq===forgeSeq&&current?.id===id){
          forgeError=sanitizeSkillError(err,tr('回退 bot-forge 升级失败。','Could not rollback upgrades.'));
        }
      }finally{
        if(epoch===generation&&seq===forgeSeq){forgeBusy=false;renderForgePanel();}
      }
    }
    function skillBotFingerprint(bot){
      if(!bot||typeof bot!=='object')return '';
      return JSON.stringify([
        bot.id||'',
        bot.settingsRevision||0,
        bot.executionLocation||'local',
        bot.nodeHostId||'',
        bot.workspaceInstanceId||'',
        bot.spaceId||'',
        bot.agent?.id||'',
        bot.agent?.codexHomeId||'',
        Array.isArray(bot.skills)?bot.skills.map(function(s){return [s?.id||'',s?.slug||'',s?.name||''];}):[],
        Array.isArray(bot.attachedLocalSkills)?bot.attachedLocalSkills:[],
        Array.isArray(bot.disabledSkillIds)?bot.disabledSkillIds:[]
      ]);
    }
    function setSkillsStatus(text,showRetry){
      skillsError=text||'';
      skillsStatus.textContent=skillsError;
      skillsRetryBtn.hidden=!showRetry;
      skillsStatusRow.hidden=!skillsError;
    }
    function createSkillBadge(label,extraClass){
      var badge=element('span',label);
      badge.className='bot-workbench-skill-badge'+(extraClass?' '+extraClass:'');
      return badge;
    }
    function renderSkillsPool(){
      if(!skillsData||!skillsData.isPersonalLocal||typeof bridge?.attachBotLocalSkill!=='function'){
        poolPicker.hidden=true;
        addLocalSkillBtn.hidden=true;
        addLocalSkillBtn.setAttribute('aria-expanded','false');
        return;
      }
      addLocalSkillBtn.hidden=false;
      poolPicker.hidden=!skillsPoolOpen;
      addLocalSkillBtn.setAttribute('aria-expanded',String(skillsPoolOpen));
      if(!skillsPoolOpen)return;
      poolList.replaceChildren();
      var matches=skillsData.pool.filter(function(item){return skillSearchMatches(item,skillsPoolFilter);});
      if(!matches.length){
        var emptyMsg=skillsData.pool.length
          ? tr('没有匹配的本机技能','No matching local skills')
          : tr('本机技能库中的技能已全部添加或暂无可用项','All local skills are already attached or none found');
        var emptyLi=element('li',emptyMsg); emptyLi.className='bot-workbench-skill-empty';
        poolList.append(emptyLi);
        return;
      }
      matches.forEach(function(item){
        var li=element('li'); li.className='bot-workbench-skill-item'; li.dataset.poolSkillSlug=item.slug;
        var meta=element('div'); meta.className='bot-workbench-skill-meta';
        var titleRow=element('div'); titleRow.className='bot-workbench-skill-title-row';
        titleRow.append(element('span',item.name)); titleRow.lastChild.className='bot-workbench-skill-name';
        var slugEl=element('span','/'+item.slug); slugEl.className='bot-workbench-skill-slug';
        titleRow.append(slugEl);
        meta.append(titleRow);
        if(item.summary){var desc=element('p',item.summary);desc.className='bot-workbench-skill-desc';meta.append(desc);}
        var addBtn=element('button','+'); addBtn.type='button';
        addBtn.className='btn bot-workbench-skill-pool-add';
        addBtn.disabled=skillsBusy;
        addBtn.setAttribute('aria-label',tr('添加到当前 Bot：','Add to this Bot: ')+item.name);
        addBtn.title=tr('绑定到此 Bot','Attach to this Bot');
        addBtn.addEventListener('click',function(){void mutateBotSkill('attachBotLocalSkill',{botId:current.id,slug:item.slug});});
        li.append(meta,addBtn);
        poolList.append(li);
      });
    }
    function renderSkillsSection(){
      skillList.replaceChildren();
      if(!current){
        addLocalSkillBtn.hidden=true;forgeReviewBtn.hidden=true;forgePanel.hidden=true;poolPicker.hidden=true;nativeDetails.hidden=true;setSkillsStatus('',false);return;
      }
      renderForgePanel();
      if(typeof bridge?.listBotSkills!=='function'||!skillsData){
        addLocalSkillBtn.hidden=true;poolPicker.hidden=true;nativeDetails.hidden=true;
        var legacy=Array.isArray(current.skills)?current.skills.filter(function(x){return typeof x?.name==='string';}):[];
        if(!legacy.length){
          var legacyEmpty=element('li',tr('尚无技能卡','No skill cards yet')); legacyEmpty.className='bot-workbench-skill-empty';
          skillList.append(legacyEmpty);
          return;
        }
        legacy.slice(0,8).forEach(function(skill){
          var li=element('li'); li.className='bot-workbench-skill-item';
          var meta=element('div'); meta.className='bot-workbench-skill-meta';
          var titleRow=element('div'); titleRow.className='bot-workbench-skill-title-row';
          var nm=element('span',skill.name); nm.className='bot-workbench-skill-name';
          titleRow.append(nm,createSkillBadge(tr('Bot 专属','Bot private'),'is-bot'));
          meta.append(titleRow);
          li.append(meta);
          skillList.append(li);
        });
        if(legacy.length>8)skillList.append(element('li',tr('在技能管理中查看其余项目','See the rest in Manage skills')));
        return;
      }
      if(typeof moreToolsCount!=='undefined'&&moreToolsCount){
        moreToolsCount.textContent=tr(skillsData.enabled.length+' 项',skillsData.enabled.length+' items');
      }
      if(!skillsData.enabled.length){
        var emptyLi=element('li',skillsData.isPersonalLocal
          ? tr('尚无已启用手艺，可点右上角「+ 从本机库添加」或「管理…」。','No enabled skills yet. Use "+ Add from local" or "Manage…".')
          : tr('尚无已启用手艺，可通过「管理…」配置。','No enabled skills yet. Configure via "Manage…".'));
        emptyLi.className='bot-workbench-skill-empty';
        emptyLi.dataset.uiDetailNote='true';
        skillList.append(emptyLi);
      }else{
        skillsData.enabled.forEach(function(item){
          var li=element('li');
          li.className='bot-workbench-skill-item'+(item.disabled?' is-disabled':'');
          li.dataset.skillSlug=item.slug;
          var meta=element('div'); meta.className='bot-workbench-skill-meta';
          var titleRow=element('div'); titleRow.className='bot-workbench-skill-title-row';
          var nameSpan=element('span',item.name); nameSpan.className='bot-workbench-skill-name';
          titleRow.append(nameSpan);
          if(item.slug&&item.slug!==item.name){
            var slugSpan=element('span','/'+item.slug); slugSpan.className='bot-workbench-skill-slug';
            titleRow.append(slugSpan);
          }
          var badge=skillSourceBadgeInfo(item,tr);
          titleRow.append(createSkillBadge(badge.label,badge.cls));
          meta.append(titleRow);
          if(item.summary){var desc=element('p',item.summary);desc.className='bot-workbench-skill-desc';meta.append(desc);}
          var controls=element('div'); controls.className='bot-workbench-skill-controls';
          var toggle=document.createElement('input');
          toggle.type='checkbox';
          toggle.setAttribute('role','switch');
          toggle.className='bot-skill-toggle';
          toggle.checked=!item.disabled;
          toggle.disabled=skillsBusy||typeof bridge?.toggleBotSkill!=='function';
          toggle.setAttribute('aria-label',tr('启用或停用手艺 '+item.name,'Toggle skill '+item.name));
          toggle.addEventListener('change',function(){
            var nextDisabled=!toggle.checked;
            void mutateBotSkill('toggleBotSkill',{botId:current.id,slug:item.slug,disabled:nextDisabled},function(){
              toggle.checked=nextDisabled;
            });
          });
          controls.append(toggle);
          var isAttached=item.sourceKind==='attached-local'||item.sourceKind==='attached'||item.sourceKind==='pool';
          if(isAttached&&typeof bridge?.detachBotLocalSkill==='function'){
            var detachBtn=element('button',tr('解绑','Detach'));
            detachBtn.type='button';
            detachBtn.className='btn bot-workbench-skill-detach';
            detachBtn.disabled=skillsBusy;
            detachBtn.setAttribute('aria-label',tr('解绑本机技能 '+item.name,'Detach local skill '+item.name));
            detachBtn.addEventListener('click',function(){void mutateBotSkill('detachBotLocalSkill',{botId:current.id,slug:item.slug});});
            controls.append(detachBtn);
          }
          li.append(meta,controls);
          skillList.append(li);
        });
      }
      renderSkillsPool();
      nativeDetails.hidden=false;
      nativeSummary.textContent=tr('底层引擎原生（只读）','Native engine skills (read-only)')+(skillsData.agentNative.length?' ('+skillsData.agentNative.length+')':'');
      nativeList.replaceChildren();
      if(!skillsData.agentNative.length){
        var nativeEmpty=element('li',tr('未检测到引擎原生技能','No native engine skills detected')); nativeEmpty.className='bot-workbench-skill-empty';
        nativeList.append(nativeEmpty);
      }else{
        skillsData.agentNative.forEach(function(item){
          var li=element('li'); li.className='bot-workbench-skill-item is-readonly'; li.dataset.nativeSkillSlug=item.slug;
          var meta=element('div'); meta.className='bot-workbench-skill-meta';
          var titleRow=element('div'); titleRow.className='bot-workbench-skill-title-row';
          var nameSpan=element('span',item.name); nameSpan.className='bot-workbench-skill-name';
          titleRow.append(nameSpan);
          if(item.slug&&item.slug!==item.name){
            var slugSpan=element('span','/'+item.slug); slugSpan.className='bot-workbench-skill-slug';
            titleRow.append(slugSpan);
          }
          var originInfo=skillNativeOriginInfo(item,tr);
          titleRow.append(createSkillBadge(originInfo.label,originInfo.cls));
          meta.append(titleRow);
          if(item.summary){var desc=element('p',item.summary);desc.className='bot-workbench-skill-desc';meta.append(desc);}
          li.append(meta);
          nativeList.append(li);
        });
      }
    }
    async function loadBotSkills(){
      if(!current||!visible||typeof bridge?.listBotSkills!=='function')return;
      var id=current.id, epoch=generation, seq=++skillsSeq, targetBot=current;
      setSkillsStatus('',false);
      try{
        var res=await bridge.listBotSkills({botId:id});
        if(!visible||epoch!==generation||seq!==skillsSeq||current?.id!==id)return;
        if(!res||res.ok===false)throw new Error(res?.message||tr('无法读取技能列表。','Could not load skills.'));
        skillsData=normalizeSkillsSnapshot(res,targetBot);
        renderSkillsSection();
        window.dispatchEvent(new CustomEvent('openbot:bot-skills-changed',{detail:{botId:id,data:res,source:'workbench'}}));
      }catch(err){
        if(!visible||epoch!==generation||seq!==skillsSeq||current?.id!==id)return;
        setSkillsStatus(sanitizeSkillError(err,tr('无法读取技能列表，请重试。','Could not load skills. Try again.')),true);
      }
    }
    async function mutateBotSkill(method,payload,onRevert){
      if(!current||!visible||skillsBusy||typeof bridge?.[method]!=='function')return;
      var id=current.id, epoch=generation, seq=++skillsSeq, targetBot=current;
      skillsBusy=true;
      setSkillsStatus('',false);
      renderSkillsSection();
      try{
        var res=await bridge[method](payload);
        if(!visible||epoch!==generation||seq!==skillsSeq||current?.id!==id)return;
        if(!res||res.ok===false){
          if(typeof onRevert==='function')onRevert();
          setSkillsStatus(sanitizeSkillError(res?.message,tr('未能更新技能设置。','Could not update skill setting.')),false);
          return;
        }
        if(res.layers){
          skillsData=normalizeSkillsSnapshot(res,targetBot);
          window.dispatchEvent(new CustomEvent('openbot:bot-skills-changed',{detail:{botId:id,data:res,source:'workbench'}}));
        }else{
          window.dispatchEvent(new CustomEvent('openbot:bot-skills-changed',{detail:{botId:id,data:null,source:'workbench'}}));
          await loadBotSkills();
        }
      }catch(err){
        if(visible&&epoch===generation&&seq===skillsSeq&&current?.id===id){
          if(typeof onRevert==='function')onRevert();
          setSkillsStatus(sanitizeSkillError(err,tr('未能更新技能设置。','Could not update skill setting.')),false);
        }
      }finally{
        if(epoch===generation){skillsBusy=false;renderSkillsSection();}
      }
    }
    var onExternalSkillsChanged=function(ev){
      var detail=ev&&ev.detail;
      if(!visible||!current||!detail||detail.source==='workbench'||detail.botId!==current.id)return;
      if(detail.data&&detail.data.layers){
        skillsData=normalizeSkillsSnapshot(detail.data,current);
        renderSkillsSection();
      }else{
        void loadBotSkills();
      }
    };
    window.addEventListener('openbot:bot-skills-changed',onExternalSkillsChanged);
    var filesRow=element('div'); filesRow.className='ob-wb-prop-row';
    var viewFilesBtn=button(tr('查看文件','View files'),'workbench-view-files',options.openFiles);
    viewFilesBtn.className='ob-wb-tbtn is-primary';
    filesRow.append(element('span',tr('关联资料与文件','Files & resources')),viewFilesBtn);
    filesRow.firstChild.className='ob-wb-prop-label';
    files.append(filesRow);
    var toolView=null,toolSeq=0,toolBusy=false,toolError='',toolNote=element('p',''); toolNote.className='cfg-note';
    toolNote.setAttribute('role','status');
    var toolRetry=button(tr('重试读取插件状态','Retry loading plugin status'),'workbench-local-tool-retry',function(){updateTool('list');});
    var toolBind=button(tr('固定入口','Pin entry'),'workbench-local-tool-pin',function(){updateTool(toolView?.bound?'pin':'bind');});
    var toolRead=button(tr('读取状态','Read status'),'workbench-local-tool-read',function(){updateTool('read');});
    var toolUnpin=button(tr('移除按钮','Remove button'),'workbench-local-tool-unpin',function(){updateTool('unpin');});
    var toolUnbind=button(tr('解除绑定','Unbind'),'workbench-local-tool-unbind',function(){updateTool('unbind');});
    function renderTool(){
      toolRetry.hidden=!toolError;
      toolBind.hidden=!toolView||!!toolView.pinned; toolBind.disabled=toolBusy||!toolView?.ready;
      toolRead.hidden=!toolView?.pinned; toolRead.disabled=toolBusy||!toolView?.ready;
      toolUnpin.hidden=!toolView?.pinned; toolUnpin.disabled=toolBusy;
      toolUnbind.hidden=!toolView?.bound; toolUnbind.disabled=toolBusy;
      toolNote.textContent=toolError||(!toolView?tr('正在检查插件状态。','Checking plugin status.'):
        !toolView.ready?tr('请在设置中安装并启用 Algorithm Lab。','Install and enable Algorithm Lab in Settings.'):
        toolView.bound&&!toolView.pinned?tr('仍绑定。解除绑定后，此工作台将无法读取插件状态。','Still bound. Unbind to remove access from this workbench.'):
        tr('Algorithm Lab · 只读状态','Algorithm Lab · Read-only status'));
    }
    async function updateTool(action){
      if(!current||!visible||localTool.hidden||(action!=='list'&&(!toolView||toolBusy)))return;
      if(action==='list'&&toolBusy)return;
      var id=current.id,epoch=generation,seq=++toolSeq;
      if(action==='list')toolError='';
      else toolBusy=true;
      renderTool();
      try{
        var reply=await bridge.botWorkbenchLocalTool({botId:id,action,...(action==='list'?{}:{expectedRevision:toolView.revision})});
        if(!visible||epoch!==generation||seq!==toolSeq||current?.id!==id)return;
        if(reply?.ok!==true||reply.botId!==id){
          if(action==='list')throw new Error();
          status.textContent=reply?.message||tr('工作台工具未完成操作。','The workbench tool action did not complete.');
          return;
        }
        toolView=reply;
        if(action==='read'){
          var modules=Array.isArray(reply.result?.modules)?reply.result.modules.length:null;
          status.textContent=tr('Algorithm Lab ','Algorithm Lab ')+reply.version+
            (modules===null?'':tr(' · 模块数：',' · Modules: ')+modules)+
            (reply.result?.hasBenchmark?(reply.result.allParityPassed?tr(' · 上次验证通过',' · Last validation passed'):tr(' · 上次验证未通过',' · Last validation failed')):'');
        }
        if(action==='unpin')status.textContent=tr('已移除按钮，插件仍绑定。','Button removed. The plugin is still bound.');
        if(action==='unbind')status.textContent=tr('此 Bot 的工作台已解除绑定。','Unbound from this Bot’s workbench.');
      }catch(_){
        if(visible&&epoch===generation&&seq===toolSeq){
          var message=tr('无法核对工作台工具状态。','Could not verify the workbench tool.');
          if(action==='list'){toolView=null;toolError=message;}
          else status.textContent=message;
        }
      }finally{
        if(epoch===generation&&seq===toolSeq){toolBusy=false;renderTool();}
      }
    }
    localTool.append(element('h3',tr('本地工具','Local tool')),toolNote,toolRetry,toolBind,toolRead,toolUnpin,toolUnbind);
    localTool.hidden=true;renderTool();
    var stopToolUpdates=bridge?.onDesktopPluginChanged?.(function(){if(visible&&current&&!localTool.hidden)updateTool('list');});
    var dshSection=element('section'), dshHeader=element('div'), dshRev=element('span',''), dshToolbar=element('div'), dshPluginsBar=element('div'), dshPanels=element('div'), dshApproval=element('div'), dshStatus=element('p','');
    dshHeader.className='bot-workbench-dsh-header';
    dshRev.className='bot-workbench-dsh-rev';
    dshToolbar.className='bot-workbench-dsh-toolbar';
    dshPluginsBar.className='bot-workbench-dsh-plugins';
    dshPluginsBar.hidden=true;
    dshPanels.className='bot-workbench-dsh-panels';
    dshApproval.className='bot-workbench-dsh-approval';
    dshApproval.hidden=true;
    dshStatus.className='cfg-note';
    dshStatus.setAttribute('role','status');
    var dshOpenMarketBtn=button(tr('+ 逛 dsh.fish','+ dsh.fish'),'workbench-dsh-open-market',function(){
      if(current&&typeof global.__openbotOpenDshMarketForBot==='function'){
        global.__openbotOpenDshMarketForBot(current.id,function(){void loadDshWorkbench();});
      }
    });
    dshOpenMarketBtn.className='ob-wb-tbtn';
    var dshOpenVisualStageBtn=button(tr('展开工作台','Open workbench'),'workbench-dsh-open-ui-stage',function(){
      openDshVisualStage();
    });
    dshOpenVisualStageBtn.className='ob-wb-tbtn is-primary';
    dshToolbar.append(dshOpenMarketBtn,dshOpenVisualStageBtn);
    dshHeader.append(element('h3',tr('可视化工作台 · 应用专精','Visual workbench & apps')),dshRev,dshToolbar);
    dshSection.className='ob-wb-sec';
    dshSection.append(dshHeader,dshPluginsBar,dshPanels,dshApproval,dshStatus);
    var codexView=null, codexRead=0, codexBusy=false, codexActivePage='overview';
    var codexSection=element('section'), codexHeader=element('div'), codexRev=element('span',''),
        codexPresetBar=element('div'), codexPresetSelect=document.createElement('select'),
        codexPresetApplyBtn=element('button',tr('应用预设','Apply preset')),
        codexCreatorToggleBtn=element('button',tr('创造模式','Creator Mode')),
        codexDshToggleBtn=element('button',tr('DSH2Codex 扩展','DSH2Codex')),
        codexMarketToggleBtn=element('button',tr('插件市场','Market')),
        codexExportBtn=element('button',tr('导出预设 JSON','Export Preset JSON')),
        codexPageTabs=document.createElement('div'),
        codexPageSummaryCard=document.createElement('div'),
        codexCreatorDrawer=document.createElement('div'),
        codexCreatorDomain=document.createElement('select'),
        codexCreatorPrompt=document.createElement('input'),
        codexCreatorBlocksWrap=document.createElement('div'),
        codexCreatorGenerateBtn=element('button',tr('一键生成工作台','One-Click Generate')),
        codexDshDrawer=document.createElement('div'),
        codexDshSampleSelect=document.createElement('select'),
        codexDshStrategySelect=document.createElement('select'),
        codexDshTargetBotInput=document.createElement('input'),
        codexDshManifestTextarea=document.createElement('textarea'),
        codexDshConvertBtn=element('button',tr('一键转译并挂载','Convert & Mount')),
        codexMarketDrawer=document.createElement('div'),
        codexConversionBanner=element('p',''),
        codexPanels=document.createElement('div'),
        codexApproval=document.createElement('div'),
        codexStatus=element('p',''),
        codexOutput=element('pre','');
    codexSection.id='workbench-codex-section';
    codexHeader.className='bot-workbench-codex-header';
    codexRev.className='bot-workbench-codex-rev';
    codexHeader.append(element('h3',tr('Codex AppServer 工作台 · 预设、Pages 与插件市场','Codex AppServer workbench · Presets, Pages & Market')),codexRev);
    codexPresetBar.className='bot-workbench-codex-bar';
    codexPresetSelect.id='workbench-codex-preset-select';
    codexPresetSelect.setAttribute('aria-label',tr('选择领域工作台预设','Select domain workbench preset'));
    codexPresetApplyBtn.id='workbench-codex-preset-apply';codexPresetApplyBtn.type='button';codexPresetApplyBtn.className='btn';
    codexCreatorToggleBtn.id='workbench-codex-creator-toggle';codexCreatorToggleBtn.type='button';codexCreatorToggleBtn.className='btn';
    codexDshToggleBtn.id='workbench-codex-dsh-toggle';codexDshToggleBtn.type='button';codexDshToggleBtn.className='btn';
    codexMarketToggleBtn.id='workbench-codex-market-toggle';codexMarketToggleBtn.type='button';codexMarketToggleBtn.className='btn';
    codexExportBtn.id='workbench-codex-preset-export';codexExportBtn.type='button';codexExportBtn.className='btn';
    codexPresetBar.append(codexPresetSelect,codexPresetApplyBtn,codexCreatorToggleBtn,codexDshToggleBtn,codexMarketToggleBtn,codexExportBtn);
    codexPageTabs.id='workbench-codex-page-tabs';
    codexPageTabs.className='bot-workbench-codex-page-tabs';
    codexPageTabs.setAttribute('role','tablist');
    codexPageTabs.hidden=true;
    codexPageSummaryCard.id='workbench-codex-page-card';
    codexPageSummaryCard.className='bot-workbench-codex-page-card';
    codexPageSummaryCard.hidden=true;
    codexCreatorDrawer.id='workbench-codex-creator-drawer';
    codexCreatorDrawer.className='bot-workbench-codex-creator';
    codexCreatorDrawer.hidden=true;
    codexCreatorDomain.id='workbench-codex-creator-domain';
    codexCreatorDomain.setAttribute('aria-label',tr('选择创造模式领域','Select Creator domain'));
    [
      ['wedding',tr('数字婚礼 (wedding)','Digital Wedding (wedding)')],
      ['engineering',tr('工程研发 (engineering)','Engineering (engineering)')],
      ['research',tr('深度调研 (research)','Research (research)')],
      ['ops',tr('运维巡检 (ops)','Operations (ops)')],
      ['product',tr('产品创作 (product)','Product Studio (product)')],
      ['custom',tr('自定义领域 (custom)','Custom Domain (custom)')]
    ].forEach(function(item){
      var opt=document.createElement('option');opt.value=item[0];opt.textContent=item[1];codexCreatorDomain.append(opt);
    });
    codexCreatorPrompt.id='workbench-codex-creator-prompt';
    codexCreatorPrompt.type='text';
    codexCreatorPrompt.placeholder=tr('描述想要一键生成的工作台，例如：数字婚礼客户素材接入与交付门禁台','Describe desired workbench, e.g. Digital wedding asset intake & gate');
    codexCreatorBlocksWrap.className='bot-workbench-codex-blocks';
    var codexBlockCheckboxes=[];
    [
      ['appserver_rpc',tr('0-LLM AppServer 管控','0-LLM AppServer RPC'),true],
      ['bridge_l2',tr('0-LLM L2 感知','0-LLM L2 Perception'),true],
      ['delegate_bot',tr('跨 Bot DSH 委派','Cross-Bot DSH Delegate'),false],
      ['turn_template',tr('1-Turn 标准化动作','1-Turn Template'),true]
    ].forEach(function(block){
      var lbl=document.createElement('label');lbl.className='bot-workbench-codex-block-item';
      var cb=document.createElement('input');cb.type='checkbox';cb.checked=block[2];cb.setAttribute('data-codex-block',block[0]);
      var span=element('span',block[1]);
      lbl.append(cb,span);
      codexBlockCheckboxes.push({id:block[0],checkbox:cb,labelSpan:span});
      codexCreatorBlocksWrap.append(lbl);
    });
    codexCreatorGenerateBtn.id='workbench-codex-creator-generate';codexCreatorGenerateBtn.type='button';codexCreatorGenerateBtn.className='btn';
    var creatorRow=document.createElement('div');creatorRow.className='bot-workbench-codex-creator-row';
    creatorRow.append(codexCreatorDomain,codexCreatorPrompt,codexCreatorGenerateBtn);
    codexCreatorDrawer.append(creatorRow,codexCreatorBlocksWrap);
    codexDshDrawer.id='workbench-codex-dsh-drawer';
    codexDshDrawer.className='bot-workbench-codex-creator';
    codexDshDrawer.hidden=true;
    codexDshSampleSelect.id='workbench-codex-dsh-sample';
    codexDshSampleSelect.setAttribute('aria-label',tr('选择 DSH 市场插件或自定义导入','Select DSH plugin sample or custom JSON'));
    codexDshStrategySelect.id='workbench-codex-dsh-strategy';
    codexDshStrategySelect.setAttribute('aria-label',tr('选择 DSH2Codex 转译策略','Select dsh2codex translation strategy'));
    [
      ['auto',tr('auto · 智能混合 (0-LLM + Turn + 必要 DSH)','auto (0-LLM + Turn + DSH)')],
      ['codex_native',tr('codex_native · 尽量全部转 Codex 原生','codex_native (All Codex Native)')],
      ['delegate_dsh',tr('delegate_dsh · 统一委派伴生 DSH Bot','delegate_dsh (Delegate DSH Bot)')]
    ].forEach(function(item){
      var opt=document.createElement('option');opt.value=item[0];opt.textContent=item[1];codexDshStrategySelect.append(opt);
    });
    codexDshTargetBotInput.id='workbench-codex-dsh-target-bot';
    codexDshTargetBotInput.type='text';
    codexDshTargetBotInput.placeholder='dsh_companion_bot';
    codexDshTargetBotInput.value='dsh_companion_bot';
    codexDshManifestTextarea.id='workbench-codex-dsh-manifest';
    codexDshManifestTextarea.rows=5;
    codexDshManifestTextarea.placeholder=tr('粘贴 DSH Manifest JSON 或导出的 openbot.codex-workbench-preset/1 JSON…','Paste DSH Manifest or openbot.codex-workbench-preset/1 JSON…');
    codexDshManifestTextarea.hidden=true;
    codexDshConvertBtn.id='workbench-codex-dsh-convert-btn';codexDshConvertBtn.type='button';codexDshConvertBtn.className='btn';
    var dshRow=document.createElement('div');dshRow.className='bot-workbench-codex-creator-row';
    dshRow.append(codexDshSampleSelect,codexDshStrategySelect,codexDshTargetBotInput,codexDshConvertBtn);
    codexDshDrawer.append(dshRow,codexDshManifestTextarea);
    codexMarketDrawer.id='workbench-codex-market-drawer';
    codexMarketDrawer.className='bot-workbench-codex-creator';
    codexMarketDrawer.hidden=true;
    codexConversionBanner.id='workbench-codex-conversion-banner';
    codexConversionBanner.className='bot-workbench-codex-banner cfg-note';
    codexConversionBanner.hidden=true;
    codexPanels.className='bot-workbench-codex-panels';
    codexApproval.className='bot-workbench-codex-approval';
    codexApproval.hidden=true;
    codexStatus.className='cfg-note';
    codexStatus.setAttribute('role','status');
    codexOutput.className='bot-workbench-codex-output bot-workbench-output';
    codexOutput.hidden=true;
    codexSection.append(codexHeader,codexPresetBar,codexPageTabs,codexPageSummaryCard,codexCreatorDrawer,codexDshDrawer,codexMarketDrawer,codexConversionBanner,codexPanels,codexApproval,codexStatus,codexOutput);
    function clearCodexApproval(){codexApproval.replaceChildren();codexApproval.hidden=true;}
    function isCodexBot(bot){return !!(bot&&(bot.agent?.id==='codex'||bot.executorBinding?.executorId==='agent:codex'));}
    function syncCodexCreatorBlockLabels(){
      var map=new Map((codexView?.creatorBlocks||[]).map(function(b){return [b.id,b.title];}));
      codexBlockCheckboxes.forEach(function(item){
        var customTitle=map.get(item.id);
        if(customTitle) item.labelSpan.textContent=customTitle;
      });
    }
    async function executeCodexAction(panelId,actionId,args,expectedRevision,approved){
      if(!current||typeof bridge?.codexWorkbenchAction!=='function'||codexBusy)return;
      var id=current.id, epoch=generation;
      codexBusy=true;clearCodexApproval();delete codexStatus.dataset.code;
      codexStatus.textContent=approved===false?tr('正在取消动作…','Canceling action…'):tr('正在执行 Codex 工作台动作…','Executing Codex workbench action…');
      var nonce='wb-'+Date.now()+'-'+Math.random().toString(36).slice(2,8);
      try{
        var res=await bridge.codexWorkbenchAction(id,{
          workbenchRevision:expectedRevision,
          panelId:panelId,
          actionId:actionId,
          arguments:args||{},
          actionNonce:nonce,
          approved:approved
        });
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(!res||res.ok===false){
          if(res?.code)codexStatus.dataset.code=String(res.code);
          else delete codexStatus.dataset.code;
          codexStatus.textContent=sanitizeErrorText(res?.message,tr('Codex 动作执行失败。','Codex action failed.'));
          if(res?.code==='CODEX_WORKBENCH_STALE') void loadCodexWorkbench();
          return;
        }
        delete codexStatus.dataset.code;
        codexStatus.textContent=tr('已完成：','Completed: ')+panelId+'.'+actionId+(res.zeroLLM?' (0-LLM)':' (1-Turn)');
        codexOutput.textContent=JSON.stringify(res.result!==undefined?res.result:res,null,2);
        codexOutput.hidden=false;
      }catch(error){
        if(!visible||epoch!==generation||current?.id!==id)return;
        delete codexStatus.dataset.code;
        codexStatus.textContent=sanitizeErrorText(error,tr('Codex 动作调用异常。','Codex action error.'));
      }finally{
        if(epoch===generation)codexBusy=false;
      }
    }
    function promptCodexApproval(panel,action,args,revision){
      clearCodexApproval();
      var summary=element('span',tr('待批准执行：','Approve execution: ')+panel.title+' / '+action.title+' ('+String(revision).slice(0,8)+')');
      var approveBtn=element('button',tr('批准执行','Approve'));
      approveBtn.id='workbench-codex-approve';approveBtn.type='button';approveBtn.className='btn';
      var cancelBtn=element('button',tr('取消','Cancel'));
      cancelBtn.id='workbench-codex-cancel';cancelBtn.type='button';cancelBtn.className='btn';
      approveBtn.onclick=function(){void executeCodexAction(panel.id,action.id,args,revision,true);};
      cancelBtn.onclick=function(){void executeCodexAction(panel.id,action.id,args,revision,false);};
      codexApproval.append(summary,approveBtn,cancelBtn);
      codexApproval.hidden=false;
      codexStatus.textContent=tr('等待工作台修订确认…','Waiting for workbench revision approval…');
    }
    async function previewPageArtifact(format){
      if(!current||typeof bridge?.codexWorkbenchPageArtifact!=='function'||codexBusy)return;
      var id=current.id, epoch=generation;
      codexBusy=true;delete codexStatus.dataset.code;codexStatus.textContent=tr('正在生成独立 Workbench Page 产物…','Generating standalone Workbench Page artifact…');
      try{
        var res=await bridge.codexWorkbenchPageArtifact(id,{presetId:codexView?.workbench?.presetId,format:format});
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(!res||res.ok===false){
          if(res?.code)codexStatus.dataset.code=String(res.code);
          codexStatus.textContent=sanitizeErrorText(res?.message,tr('读取独立 Page 产物失败。','Failed to load Page artifact.'));
          return;
        }
        delete codexStatus.dataset.code;
        codexOutput.textContent=typeof res.content==='string'?res.content:JSON.stringify(res,null,2);
        codexOutput.hidden=false;
        if(typeof res.content==='string'&&navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){
          navigator.clipboard.writeText(res.content).catch(function(){});
        }
        codexStatus.textContent=tr('已生成独立 Page：','Generated Page artifact: ')+(res.filename||format);
      }catch(error){
        if(!visible||epoch!==generation||current?.id!==id)return;
        delete codexStatus.dataset.code;
        codexStatus.textContent=sanitizeErrorText(error,tr('读取独立 Page 产物失败。','Failed to load Page artifact.'));
      }finally{
        if(epoch===generation)codexBusy=false;
      }
    }
    function renderCodexMarketDrawer(){
      codexMarketDrawer.replaceChildren();
      var market=codexView?.market;
      if(!market||!Array.isArray(market.plugins))return;
      var adapterBox=document.createElement('div');
      adapterBox.className='bot-workbench-codex-market-arch';
      adapterBox.append(element('strong',tr('DSH2Codex 统一 Adapter 架构 · 插件市场','DSH2Codex Universal Adapter · Plugin Market')));
      adapterBox.append(element('p',market.adapterArchitecture?.summary||tr('无需每个插件手写 Adapter，DSH 市场插件经 dsh2codex 自动转译后直接安装并供 Codex 调用。','dsh2codex automatically adapts DSH market plugins for Codex without per-plugin custom adapters.')).cloneNode(true));
      codexMarketDrawer.append(adapterBox);
      var list=document.createElement('div');
      list.className='bot-workbench-codex-market-list';
      market.plugins.forEach(function(plugin){
        var item=document.createElement('div');
        item.className='bot-workbench-codex-market-item';
        item.setAttribute('data-market-plugin',plugin.pluginId);
        var info=document.createElement('div');
        info.className='bot-workbench-codex-market-info';
        var tag=plugin.origin==='dsh2codex-adapter'?tr('DSH Adapter','DSH Adapter'):tr('0-to-1 原生','0-to-1 Native');
        var liveBadge=plugin.sourceOrigin==='dsh-live-catalog'?tr(' · 本机已装 DSH',' · Live DSH'):'';
        info.append(element('strong',plugin.title+' ['+tag+liveBadge+']'));
        info.append(element('span',plugin.packageName+' · '+plugin.pageUrl+' · '+plugin.panelCount+' panels / '+plugin.actionCount+' actions'));
        var btns=document.createElement('div');
        btns.className='bot-workbench-codex-actions';
        var installBtn=element('button',plugin.installed?tr('挂载此插件','Mount Plugin'):tr('安装并挂载','Install & Mount'));
        installBtn.type='button';installBtn.className='btn';
        installBtn.setAttribute('data-market-install',plugin.pluginId);
        installBtn.onclick=async function(){
          if(!current||typeof bridge?.codexWorkbenchMarketInstall!=='function'||codexBusy)return;
          var id=current.id, epoch=generation;
          codexBusy=true;delete codexStatus.dataset.code;codexStatus.textContent=tr('正在安装并挂载插件：','Installing plugin: ')+plugin.packageName;
          try{
            var res=await bridge.codexWorkbenchMarketInstall(id,{pluginId:plugin.pluginId,mount:true});
            if(!visible||epoch!==generation||current?.id!==id)return;
            if(!res||res.ok===false){
              if(res?.code)codexStatus.dataset.code=String(res.code);
              codexStatus.textContent=sanitizeErrorText(res?.message,tr('插件安装失败。','Plugin install failed.'));
              return;
            }
            delete codexStatus.dataset.code;
            codexView=res;codexActivePage='overview';renderCodexWorkbench();
            codexStatus.textContent=tr('已安装并挂载插件：','Mounted plugin: ')+(plugin.packageName||plugin.pluginId);
            if(res.conversionReport){
              codexOutput.textContent=JSON.stringify(res.conversionReport,null,2);
              codexOutput.hidden=false;
            }
          }catch(error){
            if(!visible||epoch!==generation||current?.id!==id)return;
            delete codexStatus.dataset.code;
            codexStatus.textContent=sanitizeErrorText(error,tr('插件安装失败。','Plugin install failed.'));
          }finally{
            if(epoch===generation)codexBusy=false;
          }
        };
        btns.append(installBtn);
        if(plugin.customInstalled&&typeof bridge?.codexWorkbenchMarketUninstall==='function'){
          var unBtn=element('button',tr('卸载','Uninstall'));
          unBtn.type='button';unBtn.className='btn';
          unBtn.setAttribute('data-market-uninstall',plugin.pluginId);
          unBtn.onclick=async function(){
            if(!current||codexBusy)return;
            var id=current.id, epoch=generation;
            codexBusy=true;delete codexStatus.dataset.code;
            try{
              var res=await bridge.codexWorkbenchMarketUninstall(id,{pluginId:plugin.pluginId});
              if(!visible||epoch!==generation||current?.id!==id)return;
              if(res&&res.ok!==false){
                delete codexStatus.dataset.code;
                codexView=res;renderCodexWorkbench();
                codexStatus.textContent=tr('已卸载插件：','Uninstalled plugin: ')+plugin.pluginId;
              }else{
                if(res?.code)codexStatus.dataset.code=String(res.code);
                codexStatus.textContent=sanitizeErrorText(res?.message,tr('卸载插件失败。','Failed to uninstall plugin.'));
              }
            }catch(error){
              if(!visible||epoch!==generation||current?.id!==id)return;
              delete codexStatus.dataset.code;
              codexStatus.textContent=sanitizeErrorText(error,tr('卸载插件失败。','Failed to uninstall plugin.'));
            }finally{
              if(epoch===generation)codexBusy=false;
            }
          };
          btns.append(unBtn);
        }
        item.append(info,btns);
        list.append(item);
      });
      codexMarketDrawer.append(list);
    }
    function actionVisibleOnPage(action,pageId){
      if(!pageId||pageId==='overview')return true;
      if(pageId==='console')return action.mode==='appserver_rpc'||action.mode==='bridge_l2';
      if(pageId==='workflows')return action.mode==='turn_template'||action.mode==='delegate_bot';
      return false;
    }
    function renderCodexWorkbench(){
      codexPanels.replaceChildren();clearCodexApproval();
      if(!codexView||!codexView.workbench){
        codexRev.textContent='';codexConversionBanner.hidden=true;codexPageTabs.hidden=true;codexPageSummaryCard.hidden=true;return;
      }
      var wb=codexView.workbench;
      codexRev.textContent=(wb.domain||'codex')+' · rev '+String(wb.revision||'').slice(0,8);
      var pages=Array.isArray(wb.pages)?wb.pages:[];
      if(pages.length&&!pages.some(function(p){return p.id===codexActivePage;})) codexActivePage='overview';
      codexPageTabs.replaceChildren();
      codexPageSummaryCard.replaceChildren();
      if(pages.length){
        pages.forEach(function(pg){
          var tab=element('button',pg.title);
          tab.type='button';
          tab.className='btn bot-workbench-codex-page-tab'+(pg.id===codexActivePage?' is-active':'');
          tab.setAttribute('role','tab');
          tab.setAttribute('aria-selected',pg.id===codexActivePage?'true':'false');
          tab.setAttribute('data-codex-page-tab',pg.id);
          tab.onclick=function(){codexActivePage=pg.id;renderCodexWorkbench();};
          codexPageTabs.append(tab);
        });
        codexPageTabs.hidden=false;
        var activePageObj=pages.find(function(p){return p.id===codexActivePage;})||pages[0];
        var sumTitle=element('strong',activePageObj.title+(wb.pageSlug?' · '+wb.pageSlug:''));
        var sumDesc=element('p',activePageObj.summary||'');
        sumDesc.className='cfg-note';
        codexPageSummaryCard.append(sumTitle,sumDesc);
        if(activePageObj.id==='page_spec'){
          var specMeta=element('p',(wb.pageUrl||'')+' · Agent Card (.md) · Plugin (.plugin.json)');
          specMeta.className='bot-workbench-codex-banner';
          var pageBtns=document.createElement('div');
          pageBtns.className='bot-workbench-codex-actions';
          [['html',tr('预览独立 HTML Page','Preview Standalone HTML')],['md',tr('导出 Agent Card (.md)','Export Agent (.md)')],['plugin',tr('导出标准化 Plugin JSON','Export Plugin JSON')]].forEach(function(pair){
            var b=element('button',pair[1]);
            b.type='button';b.className='btn';
            b.setAttribute('data-codex-page-export',pair[0]);
            b.onclick=function(){void previewPageArtifact(pair[0]);};
            pageBtns.append(b);
          });
          codexPageSummaryCard.append(specMeta,pageBtns);
        }
        codexPageSummaryCard.hidden=false;
      }else{
        codexPageTabs.hidden=true;codexPageSummaryCard.hidden=true;
      }
      renderCodexMarketDrawer();
      codexPresetSelect.replaceChildren();
      var listed=Array.isArray(codexView.availablePresets)?codexView.availablePresets:[];
      var hasActive=false;
      listed.forEach(function(preset){
        var opt=document.createElement('option');opt.value=preset.id;
        var originTag=preset.origin==='dsh2codex'?' [dsh2codex]':'';
        opt.textContent=preset.title+' ('+preset.domain+')'+originTag;
        if(preset.id===wb.presetId)hasActive=true;
        codexPresetSelect.append(opt);
      });
      if(wb.presetId&&!hasActive){
        var customOpt=document.createElement('option');customOpt.value=wb.presetId;customOpt.textContent=(wb.title||wb.presetId)+' ('+(wb.source||'creator')+')';
        codexPresetSelect.append(customOpt);
      }
      if(wb.presetId)codexPresetSelect.value=wb.presetId;
      syncCodexCreatorBlockLabels();
      var prevSample=codexDshSampleSelect.value;
      codexDshSampleSelect.replaceChildren();
      var samples=Array.isArray(codexView.dshMarketplaceSamples)?codexView.dshMarketplaceSamples:[];
      samples.forEach(function(sample){
        var o=document.createElement('option');o.value=sample.id;o.textContent=sample.title+' ('+sample.packageName+')';
        codexDshSampleSelect.append(o);
      });
      var customJsonOpt=document.createElement('option');customJsonOpt.value='__custom__';customJsonOpt.textContent=tr('自定义 DSH / Preset JSON 导入','Custom DSH / Preset JSON');
      codexDshSampleSelect.append(customJsonOpt);
      if(prevSample&&Array.from(codexDshSampleSelect.options).some(function(o){return o.value===prevSample;})){
        codexDshSampleSelect.value=prevSample;
      }else if(samples[0]){
        codexDshSampleSelect.value=samples[0].id;
        codexDshTargetBotInput.value=samples[0].companionBotId||'dsh_companion_bot';
      }
      codexDshManifestTextarea.hidden=codexDshSampleSelect.value!=='__custom__';
      var rep=codexView.lastConversionReport;
      if(rep&&rep.mappedCounts){
        codexConversionBanner.textContent=tr('DSH2Codex 转译来源：','DSH2Codex source: ')+String(rep.sourcePlugin||'')
          +' · RPC:'+Number(rep.mappedCounts.appserver_rpc||0)
          +' · L2:'+Number(rep.mappedCounts.bridge_l2||0)
          +' · DSH:'+Number(rep.mappedCounts.delegate_bot||0)
          +' · Turn:'+Number(rep.mappedCounts.turn_template||0);
        codexConversionBanner.hidden=false;
      }else{
        codexConversionBanner.hidden=true;
      }
      (wb.panels||[]).forEach(function(panel){
        var visibleActions=(panel.actions||[]).filter(function(act){return actionVisibleOnPage(act,codexActivePage);});
        if(codexActivePage==='page_spec'||!visibleActions.length)return;
        var card=document.createElement('div');
        card.className='bot-workbench-codex-card';
        card.setAttribute('data-codex-panel',panel.id);
        var titleEl=element('div',panel.title);titleEl.className='bot-workbench-codex-card-title';
        card.append(titleEl);
        if(panel.description){
          var desc=element('p',panel.description);desc.className='cfg-note';card.append(desc);
        }
        var fieldInputs={};
        (panel.fields||[]).forEach(function(field){
          var row=document.createElement('label');row.className='bot-workbench-codex-field';
          var input;
          if(field.type==='toggle'){
            input=document.createElement('input');input.type='checkbox';input.checked=field.defaultValue===true;
            input.id='workbench-codex-field-'+panel.id+'-'+field.id;
            row.append(input,element('span',field.label));
          }else if(field.type==='select'){
            row.append(element('span',field.label));
            input=document.createElement('select');input.id='workbench-codex-field-'+panel.id+'-'+field.id;
            (field.options||[]).forEach(function(opt){
              var o=document.createElement('option');o.value=opt.value;o.textContent=opt.label||opt.value;input.append(o);
            });
            if(field.defaultValue!==undefined)input.value=String(field.defaultValue);
            row.append(input);
          }else{
            row.append(element('span',field.label));
            input=document.createElement('input');input.type='text';input.id='workbench-codex-field-'+panel.id+'-'+field.id;
            input.placeholder=field.placeholder||'';
            input.value=field.defaultValue!==undefined?String(field.defaultValue):'';
            row.append(input);
          }
          fieldInputs[field.id]={field:field,input:input};
          card.append(row);
        });
        var actionBar=document.createElement('div');actionBar.className='bot-workbench-codex-actions';
        visibleActions.forEach(function(action){
          var btn=element('button',action.title);
          btn.id='workbench-codex-'+panel.id+'-'+action.id;
          btn.type='button';btn.className='btn';
          btn.onclick=function(){
            var args={};
            Object.keys(fieldInputs).forEach(function(fid){
              var entry=fieldInputs[fid];
              args[fid]=entry.field.type==='toggle'?!!entry.input.checked:entry.input.value;
            });
            if(action.requiresApproval===false){
              void executeCodexAction(panel.id,action.id,args,wb.revision,true);
            }else{
              promptCodexApproval(panel,action,args,wb.revision);
            }
          };
          actionBar.append(btn);
        });
        card.append(actionBar);
        codexPanels.append(card);
      });
    }
    async function loadCodexWorkbench(){
      if(!current||typeof bridge?.codexWorkbenchView!=='function')return;
      var id=current.id, epoch=generation, seq=++codexRead;
      delete codexStatus.dataset.code;
      codexStatus.textContent=tr('正在加载 Codex 工作台…','Loading Codex workbench…');
      try{
        var res=await bridge.codexWorkbenchView(id);
        if(seq!==codexRead||!visible||epoch!==generation||current?.id!==id)return;
        if(!res||res.ok===false){
          codexView=null;renderCodexWorkbench();
          if(res?.code)codexStatus.dataset.code=String(res.code);
          codexStatus.textContent=sanitizeErrorText(res?.message,tr('Codex 工作台暂不可用。','Codex workbench unavailable.'));
          return;
        }
        delete codexStatus.dataset.code;
        codexView=res;
        renderCodexWorkbench();
        codexStatus.textContent=tr('已就绪：','Ready: ')+(res.workbench?.title||res.workbench?.presetId||'Codex');
      }catch(error){
        if(seq!==codexRead||!visible||epoch!==generation||current?.id!==id)return;
        codexView=null;renderCodexWorkbench();
        delete codexStatus.dataset.code;
        codexStatus.textContent=sanitizeErrorText(error,tr('加载 Codex 工作台失败。','Failed to load Codex workbench.'));
      }
    }
    codexPresetApplyBtn.onclick=async function(){
      if(!current||typeof bridge?.codexWorkbenchPresetApply!=='function'||codexBusy)return;
      var presetId=codexPresetSelect.value;
      if(!presetId)return;
      var id=current.id, epoch=generation;
      codexBusy=true;delete codexStatus.dataset.code;codexStatus.textContent=tr('正在切换领域预设…','Switching domain preset…');
      try{
        var res=await bridge.codexWorkbenchPresetApply(id,{presetId:presetId});
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(!res||res.ok===false){
          if(res?.code)codexStatus.dataset.code=String(res.code);
          codexStatus.textContent=sanitizeErrorText(res?.message,tr('切换预设失败。','Failed to switch preset.'));
          return;
        }
        delete codexStatus.dataset.code;
        codexView=res;renderCodexWorkbench();
        codexStatus.textContent=tr('已切换预设：','Switched preset: ')+(res.workbench?.title||presetId);
      }catch(error){
        if(!visible||epoch!==generation||current?.id!==id)return;
        delete codexStatus.dataset.code;
        codexStatus.textContent=sanitizeErrorText(error,tr('切换预设失败。','Failed to switch preset.'));
      }finally{
        if(epoch===generation)codexBusy=false;
      }
    };
    codexCreatorToggleBtn.onclick=function(){
      codexCreatorDrawer.hidden=!codexCreatorDrawer.hidden;
      if(!codexCreatorDrawer.hidden){codexDshDrawer.hidden=true;codexMarketDrawer.hidden=true;}
    };
    codexDshToggleBtn.onclick=function(){
      codexDshDrawer.hidden=!codexDshDrawer.hidden;
      if(!codexDshDrawer.hidden){codexCreatorDrawer.hidden=true;codexMarketDrawer.hidden=true;}
    };
    codexMarketToggleBtn.onclick=function(){
      codexMarketDrawer.hidden=!codexMarketDrawer.hidden;
      if(!codexMarketDrawer.hidden){codexCreatorDrawer.hidden=true;codexDshDrawer.hidden=true;renderCodexMarketDrawer();}
    };
    codexDshSampleSelect.onchange=function(){
      var val=codexDshSampleSelect.value;
      codexDshManifestTextarea.hidden=val!=='__custom__';
      var sample=(codexView?.dshMarketplaceSamples||[]).find(function(s){return s.id===val;});
      if(sample&&sample.companionBotId) codexDshTargetBotInput.value=sample.companionBotId;
    };
    codexDshConvertBtn.onclick=async function(){
      if(!current||typeof bridge?.codexWorkbenchDshConvert!=='function'||codexBusy)return;
      var val=codexDshSampleSelect.value;
      var reqPayload={
        strategy:codexDshStrategySelect.value,
        targetBotId:(codexDshTargetBotInput.value||'').trim()||'dsh_companion_bot'
      };
      if(val==='__custom__'){
        try{
          reqPayload.manifest=JSON.parse(codexDshManifestTextarea.value||'{}');
        }catch{
          codexStatus.textContent=tr('粘贴的 JSON 不是合法对象。','Pasted JSON is invalid.');
          return;
        }
      }else{
        reqPayload.sampleId=val;
      }
      var id=current.id, epoch=generation;
      codexBusy=true;delete codexStatus.dataset.code;codexStatus.textContent=tr('正在通过 dsh2codex 转译并挂载工作台…','Converting and mounting workbench via dsh2codex…');
      try{
        var res=await bridge.codexWorkbenchDshConvert(id,reqPayload);
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(!res||res.ok===false){
          if(res?.code)codexStatus.dataset.code=String(res.code);
          codexStatus.textContent=sanitizeErrorText(res?.message,tr('DSH2Codex 转译失败。','DSH2Codex conversion failed.'));
          return;
        }
        delete codexStatus.dataset.code;
        codexView=res;codexDshDrawer.hidden=true;renderCodexWorkbench();
        codexStatus.textContent=tr('已转译挂载：','Converted & mounted: ')+(res.workbench?.title||val);
        codexOutput.textContent=JSON.stringify(res.conversionReport||res.convertedPreset||res.workbench,null,2);
        codexOutput.hidden=false;
      }catch(error){
        if(!visible||epoch!==generation||current?.id!==id)return;
        delete codexStatus.dataset.code;
        codexStatus.textContent=sanitizeErrorText(error,tr('DSH2Codex 转译失败。','DSH2Codex conversion failed.'));
      }finally{
        if(epoch===generation)codexBusy=false;
      }
    };
    codexCreatorGenerateBtn.onclick=async function(){
      if(!current||typeof bridge?.codexWorkbenchCreatorGenerate!=='function'||codexBusy)return;
      var blocks=codexBlockCheckboxes.filter(function(b){return b.checkbox.checked;}).map(function(b){return b.id;});
      var promptVal=(codexCreatorPrompt.value||'').trim()||codexCreatorDomain.value+' workbench';
      var id=current.id, epoch=generation;
      codexBusy=true;delete codexStatus.dataset.code;codexStatus.textContent=tr('正在生成标准化工作台…','Generating standardized workbench…');
      try{
        var res=await bridge.codexWorkbenchCreatorGenerate(id,{
          domain:codexCreatorDomain.value,
          prompt:promptVal,
          blocks:blocks
        });
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(!res||res.ok===false){
          if(res?.code)codexStatus.dataset.code=String(res.code);
          codexStatus.textContent=sanitizeErrorText(res?.message,tr('生成工作台失败。','Failed to generate workbench.'));
          return;
        }
        delete codexStatus.dataset.code;
        codexView=res;codexCreatorDrawer.hidden=true;renderCodexWorkbench();
        codexStatus.textContent=tr('已一键生成：','Generated: ')+(res.workbench?.title||promptVal);
        codexOutput.textContent=JSON.stringify(res.generatedPreset||res.activePreset||res.workbench,null,2);
        codexOutput.hidden=false;
      }catch(error){
        if(!visible||epoch!==generation||current?.id!==id)return;
        delete codexStatus.dataset.code;
        codexStatus.textContent=sanitizeErrorText(error,tr('生成工作台失败。','Failed to generate workbench.'));
      }finally{
        if(epoch===generation)codexBusy=false;
      }
    };
    codexExportBtn.onclick=function(){
      if(!codexView?.activePreset)return;
      var json=JSON.stringify(codexView.activePreset,null,2);
      codexOutput.textContent=json;
      codexOutput.hidden=false;
      if(navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){
        navigator.clipboard.writeText(json).catch(function(){});
      }
      codexStatus.textContent=tr('已输出当前工作台 Preset JSON（已尝试写入剪贴板）。','Exported current Preset JSON.');
    };
    function defaultDshBoardItems(){
      return [
        {title:'核对需求与上下文',col:'todo'},
        {title:'调用 DSH 扩展执行任务',col:'doing'},
        {title:'输出可复用交付结果',col:'done'}
      ];
    }
    function dshBoardStorageKey(botId){
      return 'openbot.dshStageBoard.'+String(botId||'');
    }
    function loadDshBoardItems(botId){
      if(!botId)return defaultDshBoardItems();
      try{
        if(typeof localStorage==='undefined')return defaultDshBoardItems();
        var raw=localStorage.getItem(dshBoardStorageKey(botId));
        if(!raw)return defaultDshBoardItems();
        var parsed=JSON.parse(raw);
        if(!Array.isArray(parsed))return defaultDshBoardItems();
        var validCols={todo:true,doing:true,done:true};
        var clean=parsed.filter(function(it){
          return it&&typeof it.title==='string'&&it.title.trim()&&validCols[it.col];
        }).map(function(it){
          return {title:it.title.trim(),col:it.col};
        });
        return clean.length?clean:defaultDshBoardItems();
      }catch(_){
        return defaultDshBoardItems();
      }
    }
    function saveDshBoardItems(botId,items){
      if(!botId)return;
      try{
        if(typeof localStorage==='undefined')return;
        localStorage.setItem(dshBoardStorageKey(botId),JSON.stringify(Array.isArray(items)?items:[]));
      }catch(_){}
    }
    var dshRead=0, dshView=null, dshBoundPlugins=[], dshInstalledWorkbenches=[], dshStageDialog=null, dshStageTab='controls',
        dshStageTitleEl=null, dshStageTabsBar=null, dshStageTabButtons=[], dshStageBodyEl=null, dshStageStatusEl=null,
        dshBoardItems=defaultDshBoardItems(), pendingApproval=null;
    function formatWorkbenchTag(wb){
      var cat=String(wb?.category||'').trim();
      var ver=String(wb?.version||'').trim().replace(/^v/i,'');
      return [cat,ver?('v'+ver):''].filter(Boolean).join(' · ')||'Workbench';
    }
    function formatWorkbenchSummary(wb){
      var raw=String(wb?.summary||'').trim();
      var cat=String(wb?.category||'').trim();
      if(cat&&raw.startsWith('['+cat+']')){
        raw=raw.slice(cat.length+2).trimStart();
      }
      return raw;
    }
    function appendInstalledWorkbenchCards(container){
      dshInstalledWorkbenches.forEach(function(wb){
        if(!wb)return;
        var wbId=String(wb.id||wb.artifactId||'').trim();
        var wbTitle=String(wb.displayName||wb.title||wbId).trim()||wbId;
        var card=element('div'); card.className='bot-workbench-dsh-card';
        if(wbId)card.dataset.workbenchId=wbId;
        var cardHead=element('div'); cardHead.className='bot-workbench-dsh-card-head';
        cardHead.append(element('strong',wbTitle));
        var tag=element('span',formatWorkbenchTag(wb));
        tag.className='bot-workbench-dsh-ui-badge';
        cardHead.append(tag);
        card.append(cardHead);
        var cleanSummary=formatWorkbenchSummary(wb);
        if(cleanSummary){
          var desc=element('p',cleanSummary);
          desc.className='cfg-note bot-workbench-dsh-card-summary';
          card.append(desc);
        }
        var actionsRow=element('div'); actionsRow.className='bot-workbench-dsh-card-actions';
        var uiBtn=document.createElement('button'); uiBtn.type='button'; uiBtn.className='btn bot-workbench-dsh-ui-badge';
        uiBtn.textContent=tr('展开界面','Open UI');
        uiBtn.onclick=function(){openDshVisualStage(wbId);};
        var chatBtn=button(tr('发到对话协同','Send to chat'),'',function(){
          sendPromptToCurrentChat('请结合工作台「'+wbTitle+'」帮我协同处理接下来的任务：');
        });
        actionsRow.append(uiBtn,chatBtn);
        card.append(actionsRow);
        container.append(card);
      });
    }
    function sendPromptToCurrentChat(textValue){
      var chatInput=document.getElementById('chat-input');
      if(!chatInput)return false;
      chatInput.value=textValue;
      chatInput.dispatchEvent(new Event('input',{bubbles:true}));
      chatInput.focus();
      return true;
    }
    function syncDshStageTabs(){
      dshStageTabButtons.forEach(function(tb){
        var selected=tb.dataset.stageTab===dshStageTab;
        tb.setAttribute('aria-selected',selected?'true':'false');
        tb.tabIndex=selected?0:-1;
      });
      if(dshStageBodyEl){
        dshStageBodyEl.setAttribute('aria-labelledby','ob-dsh-stage-tab-'+dshStageTab);
      }
    }
    function ensureDshStageDialog(){
      if(dshStageDialog)return;
      dshStageDialog=document.createElement('dialog');
      dshStageDialog.id='ob-dsh-visual-stage';
      dshStageDialog.className='ob-dsh-visual-stage';
      dshStageDialog.setAttribute('closedby','any');
      dshStageDialog.setAttribute('aria-labelledby','ob-dsh-stage-title');
      dshStageDialog.addEventListener('cancel',function(ev){ev.preventDefault();dshStageDialog.close();});
      if(!('closedBy' in HTMLDialogElement.prototype)){
        var stagePressedOutside=false;
        var isOutsideStage=function(ev){
          var r=dshStageDialog.getBoundingClientRect();
          return ev.clientX<r.left||ev.clientX>r.right||ev.clientY<r.top||ev.clientY>r.bottom;
        };
        dshStageDialog.addEventListener('pointerdown',function(ev){
          stagePressedOutside=(ev.pointerType!=='mouse'||ev.button===0)&&isOutsideStage(ev);
        });
        dshStageDialog.addEventListener('pointerup',function(ev){
          if(stagePressedOutside&&(ev.pointerType!=='mouse'||ev.button===0)&&isOutsideStage(ev)){
            dshStageDialog.close();
          }
          stagePressedOutside=false;
        });
        dshStageDialog.addEventListener('pointercancel',function(){stagePressedOutside=false;});
        dshStageDialog.addEventListener('close',function(){stagePressedOutside=false;});
      }

      var head=element('div');head.className='ob-dsh-stage__head';
      var headCopy=element('div');
      dshStageTitleEl=element('h3','');
      dshStageTitleEl.id='ob-dsh-stage-title';
      var headSub=element('div',tr('在这里使用带界面的 DSH 插件面板、编排任务看板，并将结构化结果一键发回对话。','Interact with visual DSH plugin panels, organize tasks, and send results straight back to chat.'));
      headSub.className='ob-dsh-stage__sub';
      headCopy.append(dshStageTitleEl,headSub);
      var headActions=element('div');headActions.style.display='flex';headActions.style.gap='8px';
      var addPluginFromStage=button(tr('+ 安装更多插件 (dsh.fish)','+ Add Plugins'),'ob-dsh-stage-market',function(){
        dshStageDialog.close();
        if(typeof global.__openbotOpenDshMarketForBot==='function'&&current?.id){
          global.__openbotOpenDshMarketForBot(current.id,function(){void loadDshWorkbench();});
        }
      });
      var closeStageBtn=button(tr('关闭','Close'),'ob-dsh-stage-close',function(){dshStageDialog.close();});
      headActions.append(addPluginFromStage,closeStageBtn);
      head.append(headCopy,headActions);

      dshStageTabsBar=element('div');
      dshStageTabsBar.className='ob-dsh-stage__tabs';
      dshStageTabsBar.setAttribute('role','tablist');
      dshStageTabsBar.setAttribute('aria-label',tr('可视化工作台视图','Visual workbench views'));
      dshStageTabButtons=[];
      [
        ['controls',tr('插件交互界面','Plugin UI Panels')],
        ['board',tr('协同任务看板','Collaboration Board')],
        ['handoff',tr('快速联动模板','Chat Handoff')]
      ].forEach(function(pair){
        var tb=document.createElement('button');tb.type='button';tb.className='ob-dsh-stage__tab';
        tb.id='ob-dsh-stage-tab-'+pair[0];
        tb.setAttribute('role','tab');
        tb.dataset.stageTab=pair[0];tb.textContent=pair[1];
        tb.onclick=function(){
          if(dshStageTab===pair[0])return;
          dshStageTab=pair[0];
          syncDshStageTabs();
          renderDshVisualStageBody();
        };
        dshStageTabButtons.push(tb);
        dshStageTabsBar.append(tb);
      });
      dshStageTabsBar.addEventListener('keydown',function(ev){
        if(ev.isComposing||ev.keyCode===229||ev.altKey||ev.ctrlKey||ev.metaKey||ev.shiftKey)return;
        var idx=dshStageTabButtons.indexOf(document.activeElement);
        if(idx<0)return;
        var nextIdx=-1;
        if(ev.key==='ArrowRight')nextIdx=(idx+1)%dshStageTabButtons.length;
        else if(ev.key==='ArrowLeft')nextIdx=(idx-1+dshStageTabButtons.length)%dshStageTabButtons.length;
        else if(ev.key==='Home')nextIdx=0;
        else if(ev.key==='End')nextIdx=dshStageTabButtons.length-1;
        if(nextIdx<0)return;
        ev.preventDefault();
        var target=dshStageTabButtons[nextIdx];
        dshStageTab=target.dataset.stageTab;
        syncDshStageTabs();
        renderDshVisualStageBody();
        target.focus();
      });

      dshStageBodyEl=element('div');
      dshStageBodyEl.className='ob-dsh-stage__body';
      dshStageBodyEl.setAttribute('role','tabpanel');
      dshStageBodyEl.id='ob-dsh-stage-panel';

      var foot=element('div');foot.className='ob-dsh-stage__foot';
      dshStageStatusEl=element('span',tr('与当前对话实时联动','Synced with active conversation'));
      var pinShortcutBtn=button(tr('固定到右下角快捷方式','Pin to Shortcuts'),'',async function(){
        if(bridge&&typeof bridge.addBotShortcutFeature==='function'&&current?.id){
          try{
            var pinRes=await bridge.addBotShortcutFeature({botId:current.id,feature:'workbench',title:tr('可视化工作台','Visual Workbench')});
            dshStageStatusEl.textContent=pinRes?.ok!==false?tr('已固定到右下角快捷方式','Pinned to Bot shortcuts'):tr('可在右侧「工作台」随时打开','Available anytime in Workbench tab');
          }catch(_){dshStageStatusEl.textContent=tr('可在右侧「工作台」随时打开','Available anytime in Workbench tab');}
        }else{
          dshStageStatusEl.textContent=tr('可在右侧「工作台」随时一键打开','Available anytime in Workbench tab');
        }
      });
      foot.append(dshStageStatusEl,pinShortcutBtn);
      dshStageDialog.append(head,dshStageTabsBar,dshStageBodyEl,foot);
      document.body.appendChild(dshStageDialog);
    }
    function openDshVisualStage(initialPanelId){
      if(!current)return;
      dshBoardItems=loadDshBoardItems(current.id);
      ensureDshStageDialog();
      if(initialPanelId)dshStageTab='controls';
      renderDshVisualStage(initialPanelId);
      if(!dshStageDialog.open)dshStageDialog.showModal();
    }
    function renderDshVisualStage(focusPanelId){
      if(!dshStageDialog||!current)return;
      var botLabel=current.name||tr('当前 Bot','Current Bot');
      if(dshStageTitleEl)dshStageTitleEl.textContent=tr('可视化协同工作台 · ','Visual UI Workbench · ')+botLabel;
      if(dshStageStatusEl)dshStageStatusEl.textContent=tr('与当前对话实时联动','Synced with active conversation');
      syncDshStageTabs();
      renderDshVisualStageBody(focusPanelId);
    }
    function renderDshVisualStageBody(focusPanelId){
      if(!dshStageBodyEl||!current)return;
      var body=dshStageBodyEl;
      body.replaceChildren();
      var stageStatus=dshStageStatusEl;

      if(dshStageTab==='controls'){
        var wb=dshView?.workbench||{};
        var allPanels=Array.isArray(wb.panels)?wb.panels:[];
        var panels=allPanels.filter(function(p){return p&&p.kind!=='workbench';});
        var stageWorkbenches=dshInstalledWorkbenches.length
          ? dshInstalledWorkbenches
          : allPanels.filter(function(p){return p&&p.kind==='workbench';}).map(function(p){
              return {id:p.id,displayName:p.title||p.id,summary:p.description||'',category:p.category||'',version:p.version||'',sourceUrl:p.sourceUrl||''};
            });
        if(dshBoundPlugins.length){
          var boundBox=element('div');boundBox.className='ob-dsh-stage__card';
          boundBox.append(element('h4',tr('已装配的 DSH 扩展组件','Active DSH Extensions')));
          var chipWrap=element('div');chipWrap.className='bot-workbench-dsh-plugins';
          dshBoundPlugins.forEach(function(pkg){
            var c=document.createElement('button');c.type='button';c.className='bot-workbench-dsh-chip';
            c.textContent=pkg+' · '+tr('点此发到对话调用','Send to chat');
            c.onclick=function(){
              dshStageDialog.close();
              sendPromptToCurrentChat('请结合已安装的扩展「'+pkg+'」帮我处理接下来的任务：');
            };
            chipWrap.append(c);
          });
          boundBox.append(chipWrap);
          body.append(boundBox);
        }
        var grid=element('div');grid.className='ob-dsh-stage__grid';
        var focusedCard=null;
        if(panels.length){
          panels.forEach(function(panel){
            var pCard=element('div');pCard.className='ob-dsh-stage__card';
            if(focusPanelId&&panel.id===focusPanelId){
              pCard.style.outline='2px solid var(--accent,#0b66d6)';
              focusedCard=pCard;
            }
            pCard.append(element('h4',String(panel.title||panel.id)));
            if(panel.description)pCard.append(element('p',String(panel.description)));
            var fieldValues={};
            (panel.fields||[]).forEach(function(f){
              var lbl=element('label');lbl.className='ob-dsh-stage__field';
              lbl.append(element('span',String(f.label||f.title||f.id)));
              var inp=document.createElement('input');inp.type='text';inp.value=f.defaultValue!=null?String(f.defaultValue):'';
              inp.placeholder=String(f.placeholder||f.description||'');
              fieldValues[f.id]=inp;lbl.append(inp);pCard.append(lbl);
            });
            var actWrap=element('div');actWrap.style.display='flex';actWrap.style.flexWrap='wrap';actWrap.style.gap='6px';
            (panel.actions||[]).forEach(function(act){
              var b=button(String(act.title||act.id),'',async function(){
                if(stageStatus)stageStatus.textContent=tr('正在运行：','Running: ')+(act.title||act.id)+'…';
                await executeDshAction(panel.id,act.id,wb.revision,true);
                if(stageStatus)stageStatus.textContent=dshStatus.textContent||tr('已完成操作','Action completed');
              });
              actWrap.append(b);
            });
            var sendToChatBtn=button(tr('发到对话协同','Send to chat'),'',function(){
              var summaryParts=Object.keys(fieldValues).map(function(k){return k+': '+fieldValues[k].value;}).filter(Boolean);
              dshStageDialog.close();
              sendPromptToCurrentChat('请基于工作台「'+(panel.title||panel.id)+'」继续处理'+(summaryParts.length?'（参数：'+summaryParts.join('，')+'）':'')+'：');
            });
            sendToChatBtn.classList.add('primary');
            actWrap.append(sendToChatBtn);
            pCard.append(actWrap);
            grid.append(pCard);
          });
        }
        stageWorkbenches.forEach(function(item){
          var wbId=String(item.id||item.artifactId||'').trim();
          var wbTitle=String(item.displayName||item.title||wbId).trim()||wbId;
          var wCard=element('div');wCard.className='ob-dsh-stage__card';
          if(wbId)wCard.dataset.workbenchId=wbId;
          if(focusPanelId&&wbId===focusPanelId){
            wCard.style.outline='2px solid var(--accent,#0b66d6)';
            focusedCard=wCard;
          }
          var wHead=element('div');wHead.className='ob-dsh-stage__card-head';
          wHead.append(element('h4',wbTitle));
          var wBadge=element('span',formatWorkbenchTag(item));wBadge.className='bot-workbench-dsh-ui-badge';
          wHead.append(wBadge);
          wCard.append(wHead);
          var wCleanSummary=formatWorkbenchSummary(item);
          if(wCleanSummary){
            var wSummary=element('p',wCleanSummary);wSummary.className='cfg-note';
            wCard.append(wSummary);
          }
          var noteLbl=element('label');noteLbl.className='ob-dsh-stage__field';
          noteLbl.append(element('span',tr('协同任务目标','Task Goal')));
          var noteInp=document.createElement('input');noteInp.type='text';
          noteInp.placeholder=tr('填写想交给此工作台协同处理的目标…','Describe the goal for this workbench…');
          noteLbl.append(noteInp);
          wCard.append(noteLbl);
          var wActs=element('div');wActs.className='bot-workbench-dsh-card-actions';
          var wChatBtn=button(tr('发到对话协同','Send to chat'),'',function(){
            var goal=(noteInp.value||'').trim();
            dshStageDialog.close();
            sendPromptToCurrentChat('请结合工作台「'+wbTitle+'」帮我协同处理'+(goal?'：'+goal:'接下来的任务：'));
          });
          wChatBtn.classList.add('primary');
          wActs.append(wChatBtn);
          var rawUrl=String(item.sourceUrl||'').trim();
          if(/^https:\/\//i.test(rawUrl)){
            var openUrlBtn=button(tr('打开工作台主页','Open Repository'),'',function(){
              if(typeof bridge?.openExternal==='function')Promise.resolve(bridge.openExternal(rawUrl)).catch(function(){});
              else window.open(rawUrl,'_blank','noopener,noreferrer');
            });
            wActs.append(openUrlBtn);
          }
          wCard.append(wActs);
          grid.append(wCard);
        });
        if(!panels.length&&!stageWorkbenches.length){
          var quickFormCard=element('div');quickFormCard.className='ob-dsh-stage__card';
          quickFormCard.append(element('h4',tr('结构化任务参数面板','Structured Task Composer')));
          var goalLbl=element('label');goalLbl.className='ob-dsh-stage__field';goalLbl.append(element('span',tr('任务目标','Goal')));
          var goalInp=document.createElement('input');goalInp.type='text';goalInp.placeholder=tr('例如：梳理本周上线检查项并输出表格','e.g. Audit release checklist and output table');
          goalLbl.append(goalInp);
          var fmtLbl=element('label');fmtLbl.className='ob-dsh-stage__field';fmtLbl.append(element('span',tr('交付格式','Output Format')));
          var fmtSel=document.createElement('select');
          [tr('精炼结论 + 执行清单','Summary + Checklist'),tr('对比表格','Comparison Table'),tr('可直接运行的代码/脚本','Runnable Code/Script')].forEach(function(optTxt){
            var o=document.createElement('option');o.value=optTxt;o.textContent=optTxt;fmtSel.append(o);
          });
          fmtLbl.append(fmtSel);
          var dispatchStageBtn=button(tr('一键带参数发给 Bot 执行','Send Structured Brief to Bot'),'',function(){
            var g=(goalInp.value||'').trim()||tr('按高标准梳理当前任务','Organize current task');
            dshStageDialog.close();
            sendPromptToCurrentChat('【工作台结构化任务】\n- 目标：'+g+'\n- 期望交付格式：'+fmtSel.value);
          });
          dispatchStageBtn.classList.add('primary');
          quickFormCard.append(goalLbl,fmtLbl,dispatchStageBtn);
          grid.append(quickFormCard);
        }
        body.append(grid);
        if(focusedCard&&typeof requestAnimationFrame==='function'){
          requestAnimationFrame(function(){focusedCard.scrollIntoView({block:'nearest'});});
        }
      }else if(dshStageTab==='board'){
        var cols=[['todo',tr('待推进','To Do')],['doing',tr('处理中','In Progress')],['done',tr('已完成','Done')]];
        var boardGrid=element('div');boardGrid.className='ob-dsh-stage__grid';
        cols.forEach(function(col){
          var colCard=element('div');colCard.className='ob-dsh-stage__card';
          colCard.append(element('h4',col[1]));
          dshBoardItems.filter(function(it){return it.col===col[0];}).forEach(function(it){
            var row=element('div');row.style.display='flex';row.style.justifyContent='space-between';row.style.alignItems='center';row.style.gap='6px';row.style.fontSize='12.5px';
            row.append(element('span',it.title));
            if(col[0]!=='done'){
              var askBot=button(tr('派给 Bot','Ask Bot'),'',function(){
                it.col='doing';
                saveDshBoardItems(current?.id,dshBoardItems);
                dshStageDialog.close();
                sendPromptToCurrentChat('请帮我推进看板事项：「'+it.title+'」，完成后给出核验结果。');
              });
              row.append(askBot);
            }
            colCard.append(row);
          });
          boardGrid.append(colCard);
        });
        var addRow=element('div');addRow.style.display='flex';addRow.style.gap='8px';
        var newTaskInp=document.createElement('input');newTaskInp.type='text';newTaskInp.id='ob-dsh-stage-board-input';newTaskInp.style.flex='1';newTaskInp.placeholder=tr('添加新的协同事项…','Add a new board item…');
        var addTaskBtn=button(tr('+ 添加事项','+ Add Item'),'',function(){
          var v=(newTaskInp.value||'').trim();if(!v)return;
          dshBoardItems.push({title:v,col:'todo'});
          saveDshBoardItems(current?.id,dshBoardItems);
          renderDshVisualStageBody();
          var nextInp=dshStageBodyEl?.querySelector('#ob-dsh-stage-board-input');
          if(nextInp)nextInp.focus();
        });
        addRow.append(newTaskInp,addTaskBtn);
        body.append(boardGrid,addRow);
      }else{
        var handoffGrid=element('div');handoffGrid.className='ob-dsh-stage__grid';
        [
          [tr('项目现状体检','Project Health Check'),tr('扫描当前项目目录、关键配置与待办风险，输出清晰摘要。','Scan workspace structure, key configs, and open risks.')],
          [tr('方案优劣对比','Solution Trade-off Matrix'),tr('针对当前问题给出 2–3 套可行方案的利弊表格与推荐路线。','Compare 2–3 viable approaches with trade-offs and a recommendation.')],
          [tr('交付前自检清单','Pre-Delivery Checklist'),tr('逐项核对改动边界、测试覆盖与面向用户的文案表达。','Verify scope, tests, and user-facing copy before shipping.')]
        ].forEach(function(tpl){
          var tc=element('div');tc.className='ob-dsh-stage__card';
          tc.append(element('h4',tpl[0]),element('p',tpl[1]));
          var runTpl=button(tr('带入对话立即使用','Use in Chat'),'',function(){
            dshStageDialog.close();
            sendPromptToCurrentChat('【'+tpl[0]+'】'+tpl[1]);
          });
          tc.append(runTpl);
          handoffGrid.append(tc);
        });
        body.append(handoffGrid);
      }
    }
    function clearApprovalBar(){
      pendingApproval=null;
      dshApproval.hidden=true;
      dshApproval.replaceChildren();
    }
    async function loadDshWorkbench(){
      if(!visible||!current||typeof bridge?.dshWorkbenchView!=='function'){dshSection.hidden=true;return;}
      var id=current.id, epoch=generation, seq=++dshRead;
      dshView=null; dshBoundPlugins=[]; dshInstalledWorkbenches=[]; clearApprovalBar(); dshPanels.replaceChildren(); dshPluginsBar.replaceChildren(); dshPluginsBar.hidden=true;
      var boundPlugins=[];
      delete dshStatus.dataset.code;
      delete dshRev.dataset.code;
      dshStatus.textContent=tr('正在同步插件与工作台…','Loading DSH workbench…');
      dshRev.textContent='';
      try{
        if(typeof bridge?.dshHubState==='function'){
          try{
            var hubRes=await bridge.dshHubState(id);
            var boundArr=Array.isArray(hubRes?.state?.boundPlugins)?hubRes.state.boundPlugins:(Array.isArray(hubRes?.boundPlugins)?hubRes.boundPlugins:[]);
            boundPlugins=boundArr.filter(function(p){return p&&p.enabled!==false;}).map(function(p){return String(p.title||p.source?.packageName||p.artifactId||p.id||'').trim();}).filter(Boolean);
          }catch(_){}
        }
        if(!visible||epoch!==generation||seq!==dshRead||current?.id!==id)return;
        var res=await bridge.dshWorkbenchView(id);
        if(!visible||epoch!==generation||seq!==dshRead||current?.id!==id)return;
        dshBoundPlugins=boundPlugins;
        dshInstalledWorkbenches=Array.isArray(res?.installedWorkbenches)?res.installedWorkbenches:[];
        if(dshBoundPlugins.length){
          dshBoundPlugins.forEach(function(pkg){
            var chip=document.createElement('button');chip.type='button';chip.className='bot-workbench-dsh-chip';
            chip.textContent=pkg;
            chip.title=tr('点击在对话中调用此扩展','Click to use this plugin in chat');
            chip.onclick=function(){sendPromptToCurrentChat('请结合已安装的「'+pkg+'」扩展帮我处理：');};
            dshPluginsBar.append(chip);
          });
          dshPluginsBar.hidden=false;
        }
        if(!res||res.ok!==true){
          if(res?.code==='DSH_PLUGIN_FLOW_UNAVAILABLE'){
            dshRev.textContent=tr('当前执行器独立运行','Standalone executor');
            dshRev.dataset.code='DSH_PLUGIN_FLOW_UNAVAILABLE';
            dshOpenMarketBtn.hidden=true;
            dshStatus.textContent=tr('当前 Bot 使用独立执行器，已保留历史安装的 DSH 扩展记录；也可展开通用可视化工作台协同。','Independent executor active; installed DSH plugins preserved.');
            var manifestOk=(!res.botId||res.botId===id)
              &&res.manifest
              &&res.manifest.schema==='openbot.effective-capability-manifest/1'
              &&res.manifest.botId===id
              &&res.manifest.executorIsolation
              &&res.manifest.executorIsolation.dshPluginFlowAllowed===false;
            var installed=manifestOk&&Array.isArray(res.manifest?.states?.installed)?res.manifest.states.installed:[];
            if(installed.length){
              var ul=element('ul');
              installed.slice(0,8).forEach(function(item){ul.append(element('li',String(item)+' ('+tr('已保留','preserved')+')'));});
              dshPanels.append(ul);
            }
            if(dshInstalledWorkbenches.length){
              dshView=res;
              appendInstalledWorkbenchCards(dshPanels);
            }
            return;
          }
          dshOpenMarketBtn.hidden=false;
          if(dshInstalledWorkbenches.length){
            dshView=res;
            dshStatus.textContent='';
            appendInstalledWorkbenchCards(dshPanels);
          }else{
            if(res?.code)dshStatus.dataset.code=String(res.code);
            if(res?.code==='PROFILE_NOT_FOUND'&&(!res?.message||/^BOT profile does not exist\.?$/i.test(String(res.message).trim()))){
              dshStatus.textContent=tr('当前 Bot 尚未初始化 DSH 工作台配置，首次对话或展开工作台后自动创建。','DSH workbench profile is not initialized for this Bot yet; it will be created automatically on first chat or workbench expansion.');
            }else{
              dshStatus.textContent=sanitizeErrorText(res?.message,tr('可点击上方「展开可视化工作台」与当前 Bot 协同。','Click Open UI Workbench above to collaborate visually.'));
            }
          }
          return;
        }
        delete dshRev.dataset.code;
        delete dshStatus.dataset.code;
        dshOpenMarketBtn.hidden=false;
        dshView=res;
        var wb=res.workbench||{};
        dshRev.textContent=wb.revision?('rev:'+String(wb.revision).slice(0,12)):'';
        var allPanels=Array.isArray(wb.panels)?wb.panels:[];
        var panels=allPanels.filter(function(p){return p&&p.kind!=='workbench';});
        if(!dshInstalledWorkbenches.length){
          dshInstalledWorkbenches=allPanels.filter(function(p){return p&&p.kind==='workbench';}).map(function(p){
            return {id:p.id,displayName:p.title||p.id,summary:p.description||'',category:p.category||'',version:p.version||'',sourceUrl:p.sourceUrl||''};
          });
        }
        if(!panels.length&&!dshInstalledWorkbenches.length){
          dshStatus.textContent=dshBoundPlugins.length
            ? tr('已启用 '+dshBoundPlugins.length+' 个扩展组件','Active plugins: '+dshBoundPlugins.length)
            : '';
          return;
        }
        dshStatus.textContent='';
        panels.forEach(function(panel){
          var card=element('div'); card.className='bot-workbench-dsh-card';
          var cardHead=element('div'); cardHead.className='bot-workbench-dsh-card-head';
          cardHead.append(element('strong',String(panel.title||panel.id)));
          var uiBadge=document.createElement('button'); uiBadge.type='button'; uiBadge.className='btn bot-workbench-dsh-ui-badge';
          uiBadge.textContent=tr('展开界面','Open UI');
          uiBadge.onclick=function(){openDshVisualStage(panel.id);};
          cardHead.append(uiBadge);
          card.append(cardHead);
          var acts=Array.isArray(panel.actions)?panel.actions:[];
          var row=element('div');
          acts.forEach(function(act){
            var actBtn=button(String(act.title||act.id),'workbench-dsh-'+String(panel.id).replace(/[^a-zA-Z0-9_-]/g,'_')+'-'+String(act.id).replace(/[^a-zA-Z0-9_-]/g,'_'),function(){
              requestApproval(panel,act,wb.revision);
            });
            actBtn.dataset.panelId=String(panel.id);
            actBtn.dataset.actionId=String(act.id);
            row.append(actBtn);
          });
          card.append(row);
          dshPanels.append(card);
        });
        appendInstalledWorkbenchCards(dshPanels);
      }catch(_){
        if(visible&&epoch===generation&&seq===dshRead){
          dshStatus.textContent=tr('读取工作台失败，请稍后重试。','Failed to load workbench.');
        }
      }
    }
    function requestApproval(panel,act,revision){
      if(!current||!visible||typeof bridge?.dshWorkbenchAction!=='function')return;
      clearApprovalBar();
      pendingApproval={panelId:panel.id,actionId:act.id,revision:revision,opener:document.activeElement};
      var wemika=panel.id==='wemika/mac';
      var promptText=element('span',wemika
        ? tr('继续请求桌面确认「'+String(act.title||act.id)+'」？','Continue to desktop confirmation for "'+String(act.title||act.id)+'"?')
        : tr('Harvis 版本绑定审批 · 确认在 rev '+String(revision).slice(0,12)+' 执行「'+String(act.title||act.id)+'」？',
          'Harvis revision-bound approval · Run "'+String(act.title||act.id)+'" on rev '+String(revision).slice(0,12)+'?'));
      var approveBtn=button(wemika?tr('继续并请求授权','Continue to authorization'):tr('批准并执行 (0-LLM)','Approve & run (0-LLM)'),'workbench-dsh-approve',async function(){
        await executeDshAction(panel.id,act.id,revision,true);
      });
      var cancelBtn=button(tr('取消','Cancel'),'workbench-dsh-cancel',async function(){
        await executeDshAction(panel.id,act.id,revision,false);
      });
      dshApproval.append(promptText,approveBtn,cancelBtn);
      dshApproval.hidden=false;
      cancelBtn.focus();
    }
    async function executeDshAction(panelId,actionId,workbenchRevision,approved){
      if(!current||!visible||typeof bridge?.dshWorkbenchAction!=='function')return;
      var id=current.id, epoch=generation;
      var wemika=panelId==='wemika/mac';
      var opener=pendingApproval?.panelId===panelId&&pendingApproval?.actionId===actionId?pendingApproval.opener:null;
      clearApprovalBar();
      if(opener?.isConnected&&dshPanels.contains(opener))opener.focus();
      delete dshStatus.dataset.code;
      dshStatus.textContent=wemika
        ? (approved?tr('正在等待桌面授权并核验小窗状态…','Waiting for desktop authorization and checking window state…'):tr('正在取消小窗操作…','Canceling window action…'))
        : (approved?tr('正在执行 0-LLM 操作…','Executing 0-LLM action…'):tr('正在取消操作…','Canceling action…'));
      try{
        var nonce;
        if(wemika){
          if(!window.crypto||typeof window.crypto.randomUUID!=='function'){
            dshStatus.dataset.code='WEMIKA_SECURE_NONCE_UNAVAILABLE';
            dshStatus.textContent=tr('此环境无法生成安全请求编号，小窗操作未提交。','This environment cannot create a secure request ID; the window action was not submitted.');
            return;
          }
          nonce=window.crypto.randomUUID();
        }else nonce='wb_'+Date.now()+'_'+Math.random().toString(16).slice(2,10);
        var res=await bridge.dshWorkbenchAction(id,{
          workbenchRevision:workbenchRevision,
          panelId:panelId,
          actionId:actionId,
          arguments:{},
          actionNonce:nonce,
          approved:approved
        });
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(wemika&&(res?.code==='WEMIKA_OUTCOME_UNKNOWN'||res?.status==='unknown')){
          dshStatus.dataset.code='WEMIKA_OUTCOME_UNKNOWN';
          dshStatus.textContent=tr('小窗操作结果待核对，请先查看会话状态。','Window action result needs verification. Check the session state first.');
          return;
        }
        if(res?.ok===true){
          delete dshStatus.dataset.code;
          if(wemika){
            var data=res.data&&typeof res.data==='object'?res.data:{};
            var stateLabels={
              idle:tr('小窗空闲','Window idle'),
              starting:tr('小窗启动中','Window starting'),
              live:tr('小窗运行中','Window live'),
              stopping:tr('小窗停止中','Window stopping'),
              closed:tr('小窗已关闭','Window closed'),
              orphaned:tr('小窗状态待核对','Window state needs verification'),
              error:tr('小窗操作失败','Window action failed'),
              failed:tr('小窗操作失败','Window action failed')
            };
            var stateText=stateLabels[String(data.state||'')]||tr('小窗状态待核对','Window state needs verification');
            var restored=data.restored&&typeof data.restored==='object'?data.restored:{};
            function restoreText(key,label){
              if(typeof restored[key]!=='boolean')return label+tr('待核对',' needs verification');
              return label+(restored[key]?tr('已归位',' restored'):tr('未归位',' not restored'));
            }
            dshStatus.textContent=stateText+' · '+restoreText('finder','Finder')+' · '+restoreText('notes','Notes');
            if(data.state==='error'||data.state==='failed')dshStatus.dataset.code='WEMIKA_ACTION_FAILED';
            else if(!stateLabels[String(data.state||'')])dshStatus.dataset.code='WEMIKA_STATE_UNKNOWN';
            return;
          }
          dshStatus.textContent=tr('0-LLM 操作已完成：','0-LLM action completed: ')+actionId;
          return;
        }
        if(res?.code==='DSH_WORKBENCH_STALE'){
          dshStatus.dataset.code='DSH_WORKBENCH_STALE';
          dshStatus.textContent=tr('工作台版本已过期，正在自动刷新…','Workbench revision is outdated; refreshing…');
          await loadDshWorkbench();
          return;
        }
        if(res?.code==='DSH_WORKBENCH_APPROVAL_CANCELED'||res?.canceled===true){
          delete dshStatus.dataset.code;
          dshStatus.textContent=tr('已取消审批，未修改 Bot 状态。','Approval canceled; Bot state unchanged.');
          return;
        }
        if(res?.code)dshStatus.dataset.code=String(res.code);
        dshStatus.textContent=sanitizeErrorText(res?.message,tr('0-LLM 操作未成功。','0-LLM action did not succeed.'));
      }catch(_){
        if(visible&&epoch===generation){
          if(wemika){
            dshStatus.dataset.code='WEMIKA_OUTCOME_UNKNOWN';
            dshStatus.textContent=tr('小窗操作结果待核对，请先查看会话状态。','Window action result needs verification. Check the session state first.');
          }else{
            delete dshStatus.dataset.code;
            dshStatus.textContent=tr('执行工作台操作时出错。','Error executing workbench action.');
          }
        }
      }
    }
    var sharedWorkbench=mountSharedWorkbench({bridge,tr,element,button});
    root.append(workflows,skills,dshSection,sharedWorkbench.section,codexSection,files,permission,localTool,status);
    function refresh(bot,isVisible){
      var prevBotId=current?.id;
      var changed=prevBotId!==bot?.id||visible!==!!isVisible;
      current=bot;visible=!!isVisible;root.hidden=!visible;
      void sharedWorkbench.update(bot,visible);
      if(changed){
        clearTimeout(permissionTimer);permissionRead++;dshRead++;codexRead++;
        generation++;report='';busy=false;grant=null;status.textContent='';output.textContent='';output.hidden=true;copy.hidden=true;
        permissionBusy=false;
        dshView=null;dshInstalledWorkbenches=[];clearApprovalBar();dshPanels.replaceChildren();delete dshStatus.dataset.code;delete dshRev.dataset.code;dshStatus.textContent='';dshRev.textContent='';
        codexView=null;codexBusy=false;codexActivePage='overview';clearCodexApproval();codexPanels.replaceChildren();delete codexStatus.dataset.code;codexStatus.textContent='';codexRev.textContent='';codexOutput.textContent='';codexOutput.hidden=true;codexCreatorDrawer.hidden=true;codexDshDrawer.hidden=true;codexMarketDrawer.hidden=true;codexPageTabs.hidden=true;codexPageSummaryCard.hidden=true;codexConversionBanner.hidden=true;
        toolView=null;toolBusy=false;toolError='';toolSeq++;renderTool();
        sopList.replaceChildren();sopStatus.textContent='';sopRevision=0;
        lastSkillSyncRoot='';syncSkillsBtn.disabled=false;skillSyncForceBtn.hidden=true;skillSyncForceBtn.disabled=false;skillSyncStatus.textContent='';
        skillsSeq++;skillsBusy=false;skillsData=null;skillsError='';skillsPoolOpen=false;skillsPoolFilter='';skillsFingerprint='';poolSearch.value='';
        forgeSeq++;forgeOpen=false;forgeBusy=false;forgeData=null;forgeError='';forgeStageDir='';forgeSelectedRole='';forgeIncludePersona=true;forgeCheckedSkills=Object.create(null);forgeEvoTab='funnel';renderForgePanel();
        nativeDetails.open=false;moreToolsDetails.open=false;setSkillsStatus('',false);
        summarize.setAttribute('aria-disabled','false');
        draftRead++;saved.open=false;savedList.replaceChildren();savedStatus.textContent='';savedPreview.textContent='';savedPreview.hidden=true;
      }
      if(prevBotId!==bot?.id){
        dshBoardItems=loadDshBoardItems(bot?.id);
      }
      if(dshStageDialog?.open){
        if(!visible||!bot)dshStageDialog.close();
        else if(prevBotId!==bot?.id)renderDshVisualStage();
      }
      if(!visible||!bot)return;
      acceptance.hidden=typeof bridge?.botActiveAcceptance!=='function';
      if(changed&&!acceptance.hidden){acceptanceRevision=null;acceptanceMode='off';select.value='off';acceptanceStatus.textContent='';acceptanceSetting();}
      summarize.disabled=typeof bridge?.botWorkbenchSummary!=='function';
      saved.hidden=typeof bridge?.botWorkbenchDeliveryDrafts!=='function'||!!bot.agent?.id||['node','remote'].includes(bot.executionLocation);
      if(changed)void loadSopPlaybooks();
      dshSection.hidden=['node','remote'].includes(bot.executionLocation)||typeof bridge?.dshWorkbenchView!=='function';
      if(changed&&!dshSection.hidden)void loadDshWorkbench();
      codexSection.hidden=['node','remote'].includes(bot.executionLocation)||!isCodexBot(bot)||typeof bridge?.codexWorkbenchView!=='function';
      if(changed&&!codexSection.hidden)void loadCodexWorkbench();
      var nextSkillFp=skillBotFingerprint(bot);
      if(typeof bridge?.listBotSkills==='function'){
        if(changed||nextSkillFp!==skillsFingerprint){
          skillsFingerprint=nextSkillFp;
          renderSkillsSection();
          void loadBotSkills();
        }
      }else{
        renderSkillsSection();
      }
      if(changed){
        localTool.hidden=['node','remote'].includes(bot.executionLocation)||typeof bridge?.botWorkbenchLocalTool!=='function';
        if(!localTool.hidden)updateTool('list');
      }
      permission.hidden=bot.executionLocation!=='node'||typeof bridge?.workstationObservationMode!=='function';
      if(changed&&!permission.hidden){showMode(null);refreshObservationPermission();}
    }
    return {render:refresh,destroy:function(){
      generation++;visible=false;clearTimeout(permissionTimer);unsubscribeTask?.();unsubscribePermission?.();unsubscribeConfig?.();unsubscribeState?.();stopToolUpdates?.();
      void sharedWorkbench.update(null,false);
      window.removeEventListener('openbot:sop-updated',onSopUpdated);
      window.removeEventListener('openbot:bot-skills-changed',onExternalSkillsChanged);
      if(dshStageDialog){if(dshStageDialog.open)dshStageDialog.close();dshStageDialog.remove();dshStageDialog=null;}
      root.replaceChildren();
    }};
  }

  var sharedSlashState = {
    activeController: null
  };

  function createSlashSkillsController(opts){
    opts = opts || {};
    var doc = (opts.input && opts.input.ownerDocument) || document;
    var input = opts.input || doc.getElementById('chat-input');
    if (!input) return null;
    if (input.__openbotSlashCleanup){
      try { input.__openbotSlashCleanup(); } catch (_){}
    }
    var tr = typeof opts.tr === 'function' ? opts.tr : function(zh){ return zh; };
    var getBridge = function(){ return opts.bridge || global.grokbot || null; };
    var getActiveBot = typeof opts.getActiveBot === 'function' ? opts.getActiveBot : function(){ return null; };
    var isActive = typeof opts.isActive === 'function' ? opts.isActive : function(){ return true; };
    var isMentionOpen = typeof opts.isMentionOpen === 'function' ? opts.isMentionOpen : function(){ return false; };
    var toast = typeof opts.toast === 'function' ? opts.toast : function(){};
    var onChange = typeof opts.onChange === 'function' ? opts.onChange : function(){};

    var selectedByBot = new Map();
    var cacheByBot = new Map();
    var inFlightByBot = new Map();
    var bindingByBot = new Map();
    var popupEpoch = 0;
    var waitingForSuggestions = '';
    var fetchSeq = 0;
    var disposed = false;
    var blurTimer = null;
    var lastBotId = '';
    var popoverState = { open: false, botId: '', match: null, items: [], activeIndex: 0 };

    var bar = input.closest('.chat-input-bar') || input.closest('.composer') || input.parentElement;
    var anchor = input.closest('.composer');
    var insertBeforeNode = (bar && anchor && anchor.parentElement === bar) ? anchor : input;
    if (bar){
      Array.prototype.forEach.call(bar.querySelectorAll('.ob-slash-feedback, .ob-slash-popover, .ob-skill-capsules'), function(oldNode){
        oldNode.remove();
      });
    }
    var feedback = doc.createElement('div');
    feedback.className = 'ob-slash-feedback';
    feedback.setAttribute('role','status');
    feedback.setAttribute('aria-atomic','true');
    function skillFeedback(message,state){
      feedback.dataset.state=state||'';
      feedback.textContent=message||'';
    }
    var popover = doc.createElement('div');
    popover.className = 'ob-slash-popover';
    popover.id = 'ob-slash-popover';
    // Rows can offer an independent, persistent bind action beside the
    // one-turn choice. A listbox option cannot contain those buttons.
    popover.setAttribute('role', 'grid');
    popover.setAttribute('aria-label', tr('选择技能或快捷指令', 'Choose a skill or quick command'));
    popover.hidden = true;

    var capsulesBar = doc.createElement('div');
    capsulesBar.className = 'ob-skill-capsules';
    capsulesBar.id = 'ob-skill-capsules';
    capsulesBar.setAttribute('role', 'list');
    capsulesBar.setAttribute('aria-label', tr('本轮已选技能', 'Selected skills for this turn'));
    capsulesBar.hidden = true;

    if (bar && insertBeforeNode && insertBeforeNode.parentElement === bar){
      bar.insertBefore(feedback, insertBeforeNode);
      bar.insertBefore(popover, insertBeforeNode);
      bar.insertBefore(capsulesBar, insertBeforeNode);
    }

    function fallbackSnapshotForBot(bot){
      var list = Array.isArray(bot?.skills) ? bot.skills : [];
      return {
        ok: true,
        botId: String(bot?.id || ''),
        isPersonalLocal: isPersonalLocalBot(bot),
        enabled: list.map(function(s){ return normalizeSkillItem(s, 'bot'); }).filter(Boolean),
        active: list.map(function(s){ return normalizeSkillItem(s, 'bot'); }).filter(function(s){ return s && !s.disabled; }),
        pool: [],
        agentNative: []
      };
    }
    function snapshotForBot(bot){
      if (!bot || !bot.id) return null;
      var cached = cacheByBot.get(bot.id);
      if (cached && cached.data) return cached.data;
      return fallbackSnapshotForBot(bot);
    }
    function knownSlugsForBot(bot){
      var snap = snapshotForBot(bot);
      var set = new Set();
      if (!snap) return set;
      snap.active.forEach(function(item){ set.add(item.slug); });
      if (snap.isPersonalLocal){
        snap.pool.forEach(function(item){ set.add(item.slug); });
      }
      return set;
    }
    function getSelectedSkills(botId){
      var id = String(botId || '');
      if (!id) return [];
      var list = selectedByBot.get(id);
      return Array.isArray(list) ? list.slice() : [];
    }
    function addCapsule(botId, item){
      var id = String(botId || '');
      var slug = String(item?.slug || '').trim().slice(0, 120);
      if (!id || !slug) return false;
      var currentList = selectedByBot.get(id) || [];
      if (currentList.some(function(x){ return x.slug === slug; })) return false;
      if (currentList.length >= 10){
        toast(tr('单轮最多显式指定 10 个技能', 'Up to 10 explicit skills per turn'));
        return false;
      }
      var nextList = currentList.concat([{
        slug: slug,
        name: String(item.name || slug),
        sourceKind: String(item.sourceKind || 'bot')
      }]);
      selectedByBot.set(id, nextList);
      renderSelectedCapsules();
      onChange({ botId: id, selected: nextList.slice() });
      return true;
    }
    function removeCapsule(botId, slug){
      var id = String(botId || '');
      var currentList = selectedByBot.get(id);
      if (!currentList || !currentList.length) return;
      var nextList = currentList.filter(function(x){ return x.slug !== slug; });
      if (nextList.length) selectedByBot.set(id, nextList);
      else selectedByBot.delete(id);
      renderSelectedCapsules();
      onChange({ botId: id, selected: nextList.slice() });
    }
    function clearSelectedSkills(botId){
      var id = String(botId || '');
      if (!id) return;
      selectedByBot.delete(id);
      renderSelectedCapsules();
    }
    function renderSelectedCapsules(){
      var bot = getActiveBot();
      var botId = bot && bot.id ? String(bot.id) : '';
      var items = botId ? getSelectedSkills(botId) : [];
      capsulesBar.replaceChildren();
      if (!items.length || !isActive()){
        capsulesBar.hidden = true;
        return;
      }
      capsulesBar.hidden = false;
      items.forEach(function(item){
        var chip = doc.createElement('span');
        chip.className = 'ob-skill-capsule';
        chip.setAttribute('role', 'listitem');
        chip.dataset.skillSlug = item.slug;
        var label = doc.createElement('span');
        label.className = 'ob-skill-capsule-label';
        label.textContent = '✦ /' + item.slug;
        var removeBtn = doc.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'ob-skill-capsule-remove';
        removeBtn.textContent = '×';
        removeBtn.setAttribute('aria-label', tr('移除技能 /' + item.slug, 'Remove skill /' + item.slug));
        removeBtn.addEventListener('mousedown', function(ev){ ev.preventDefault(); });
        removeBtn.addEventListener('click', function(){
          removeCapsule(botId, item.slug);
          input.focus();
        });
        chip.append(label, removeBtn);
        capsulesBar.append(chip);
      });
    }
    function closePopover(){
      popupEpoch++;
      waitingForSuggestions='';
      skillFeedback();
      popoverState = { open: false, botId: '', match: null, items: [], activeIndex: 0 };
      popover.hidden = true;
      popover.replaceChildren();
      // #chat-input is a multiline textbox. Its suggestions are a separate
      // grid, so only own ARIA references while the popup is visible.
      if (input.getAttribute('aria-controls')===popover.id){
        input.removeAttribute('aria-activedescendant');
        input.removeAttribute('aria-controls');
        input.removeAttribute('aria-autocomplete');
      }
    }
    function ensureSkillsLoaded(bot, force){
      var bridge = getBridge();
      if (!bot || !bot.id || typeof bridge?.listBotSkills !== 'function') return Promise.resolve(null);
      var botId = String(bot.id);
      var cached = cacheByBot.get(botId);
      if (!force && cached && (Date.now() - cached.fetchedAt) < 15000){
        return Promise.resolve(cached.data);
      }
      if (!force && inFlightByBot.has(botId)) return inFlightByBot.get(botId);
      var seq = ++fetchSeq;
      var promise = Promise.resolve().then(function(){
        return bridge.listBotSkills({ botId: botId });
      }).then(function(res){
        if(inFlightByBot.get(botId)!==promise)return null;
        inFlightByBot.delete(botId);
        if (disposed || !res || res.ok === false || (cacheByBot.get(botId)?.seq||0)>seq) return null;
        var data = normalizeSkillsSnapshot(res, bot);
        cacheByBot.set(botId, { raw: res, data: data, fetchedAt: Date.now(), seq: seq });
        if ((waitingForSuggestions===botId||popoverState.botId===botId) &&
            (doc.activeElement===input||popover.contains(doc.activeElement))){
          var activeBot = getActiveBot();
          if (activeBot && activeBot.id === botId){
            var caret = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
            if (parseSlashQuery(input.value, caret, knownSlugsForBot(activeBot))){
              renderPopover();
            }
          }
        }
        return data;
      }).catch(function(){
        if(inFlightByBot.get(botId)===promise)inFlightByBot.delete(botId);
        return null;
      });
      inFlightByBot.set(botId, promise);
      return promise;
    }
    async function promotePoolSkill(bot, item, btn){
      var bridge = getBridge();
      if (!bot || !bot.id || !item || typeof bridge?.attachBotLocalSkill !== 'function') return;
      var botId = String(bot.id);
      var pending=bindingByBot.get(botId)||new Set();
      if(pending.has(item.slug))return;
      pending.add(item.slug);
      bindingByBot.set(botId,pending);
      var openedAt=popupEpoch;
      function visible(){
        return openedAt===popupEpoch && popoverState.open && popoverState.botId===botId &&
          popoverState.items.some(function(entry){return entry.slug===item.slug;});
      }
      function reportFailure(error){
        if(disposed||getActiveBot()?.id!==botId||!isActive())return;
        var message=sanitizeSkillError(error,tr('未能绑定本机技能。','Could not attach local skill.'));
        if(visible())skillFeedback(message,'error');
        else toast(message);
      }
      skillFeedback();
      if (btn) {btn.disabled = true;btn.setAttribute('aria-busy','true');}
      try {
        var res = await bridge.attachBotLocalSkill({ botId: botId, slug: item.slug });
        if (disposed) return;
        if (!res || res.ok === false){
          reportFailure(res?.message);
          return;
        }
        if (getActiveBot()?.id !== botId){
          cacheByBot.delete(botId);
          inFlightByBot.delete(botId);
          return;
        }
        if (res.layers){
          cacheByBot.set(botId, { raw: res, data: normalizeSkillsSnapshot(res, bot), fetchedAt: Date.now(), seq: ++fetchSeq });
        } else {
          var prev = cacheByBot.get(botId)?.data || fallbackSnapshotForBot(bot);
          var promoted = { ...item, sourceKind: 'attached-local', attached: true, disabled: false };
          var nextData = {
            ...prev,
            enabled: [promoted].concat(prev.enabled.filter(function(x){ return x.slug !== item.slug; })),
            active: [promoted].concat(prev.active.filter(function(x){ return x.slug !== item.slug; })),
            pool: prev.pool.filter(function(x){ return x.slug !== item.slug; })
          };
          cacheByBot.set(botId, { raw: null, data: nextData, fetchedAt: Date.now(), seq: ++fetchSeq });
          void ensureSkillsLoaded(bot, true);
        }
        global.dispatchEvent(new CustomEvent('openbot:bot-skills-changed', {
          detail: { botId: botId, data: res.layers ? res : null, source: 'slash-popover' }
        }));
        // The promoted row already displays its source. A floating toast
        // covers the keyboard selection and the next action on small screens.
        if(visible()&&isActive()){
          renderPopover();
          skillFeedback(tr('已绑定「' + item.name + '」到当前 Bot', 'Attached "' + item.name + '" to this Bot'),'success');
        }
      } catch (err){
        reportFailure(err);
      } finally {
        pending.delete(item.slug);
        if(!pending.size)bindingByBot.delete(botId);
        if(!disposed&&popoverState.botId===botId){
          Array.prototype.forEach.call(popover.querySelectorAll('.ob-slash-option-bind'),function(control){
            if(control.closest('[data-slash-slug]')?.dataset.slashSlug!==item.slug)return;
            control.disabled=false;
            control.removeAttribute('aria-busy');
          });
        }
      }
    }
    function selectPopoverItem(entry){
      if (!entry || !popoverState.match) return;
      var bot = getActiveBot();
      var match = popoverState.match;
      if (entry.group === 'command'){
        closePopover();
        removeSlashMatchFromInput(input, match, '/' + entry.slug);
        return;
      }
      if (bot && bot.id){
        addCapsule(bot.id, entry.item);
      }
      closePopover();
      removeSlashMatchFromInput(input, match, '');
    }
    function updateSelectionVisuals(){
      var rows = popover.querySelectorAll('.ob-slash-option[role="row"]');
      Array.prototype.forEach.call(rows, function(row, idx){
        var selected = idx === popoverState.activeIndex;
        row.setAttribute('aria-selected', selected ? 'true' : 'false');
        if (selected) input.setAttribute('aria-activedescendant',row.id);
        if (selected && typeof row.scrollIntoView === 'function'){
          row.scrollIntoView({ block: 'nearest' });
        }
      });
    }
    function renderPopover(){
      if (disposed || !isActive() || isMentionOpen()){
        closePopover();
        return;
      }
      var bot = getActiveBot();
      if (!bot || !bot.id){
        closePopover();
        return;
      }
      var botId = String(bot.id);
      if (botId !== lastBotId){
        lastBotId = botId;
        renderSelectedCapsules();
      }
      var caret = typeof input.selectionStart === 'number' ? input.selectionStart : String(input.value || '').length;
      var known = knownSlugsForBot(bot);
      var match = parseSlashQuery(input.value, caret, known);
      if (!match){
        closePopover();
        return;
      }
      var bridge = getBridge();
      if (typeof bridge?.listBotSkills === 'function' && !cacheByBot.has(botId)){
        void ensureSkillsLoaded(bot, false);
      }
      var snap = snapshotForBot(bot);
      var group1 = snap.active.filter(function(item){ return skillSearchMatches(item, match.query); });
      var group2 = snap.isPersonalLocal
        ? snap.pool.filter(function(item){ return skillSearchMatches(item, match.query); })
        : [];
      var group3 = SLASH_BUILTIN_COMMANDS.map(function(cmd){
        return {
          slug: cmd.slug,
          name: tr(cmd.nameZh, cmd.nameEn),
          summary: tr(cmd.descZh, cmd.descEn),
          triggers: [cmd.slug]
        };
      }).filter(function(cmd){ return skillSearchMatches(cmd, match.query); });

      var sections = [];
      if (group1.length){
        sections.push({ key: 'enabled', label: tr('本 Bot 手艺（支持自动触发）', 'This Bot’s skills (auto-trigger supported)'), items: group1 });
      }
      if (group2.length){
        sections.push({ key: 'pool', label: tr('本机技能库（本次临时召唤）', 'Local skill library (this turn only)'), items: group2 });
      }
      if (group3.length){
        sections.push({ key: 'command', label: tr('快捷指令', 'Quick commands'), items: group3 });
      }

      var flatItems = [];
      sections.forEach(function(sec){
        sec.items.forEach(function(item){
          flatItems.push({ group: sec.key, slug: item.slug, item: item });
        });
      });

      if (!flatItems.length){
        closePopover();
        if(inFlightByBot.has(botId))waitingForSuggestions=botId;
        return;
      }
      waitingForSuggestions='';

      var prevSlug = popoverState.open && popoverState.items[popoverState.activeIndex]
        ? popoverState.items[popoverState.activeIndex].slug
        : '';
      var preservedIdx = prevSlug ? flatItems.findIndex(function(x){ return x.slug === prevSlug; }) : -1;
      var nextIdx = preservedIdx >= 0 ? preservedIdx : Math.max(0, Math.min(popoverState.activeIndex, flatItems.length - 1));

      popoverState = { open: true, botId: botId, match: match, items: flatItems, activeIndex: nextIdx };
      popover.replaceChildren();
      popover.hidden = false;
      input.setAttribute('aria-controls',popover.id);
      input.setAttribute('aria-autocomplete','list');

      var optionCounter = 0;
      sections.forEach(function(sec){
        var groupLabel = doc.createElement('div');
        groupLabel.className = 'ob-slash-group-label';
        groupLabel.setAttribute('role', 'presentation');
        groupLabel.textContent = sec.label;
        popover.append(groupLabel);

        sec.items.forEach(function(item){
          var currentIdx = optionCounter++;
          var entry = flatItems[currentIdx];
          var row = doc.createElement('div');
          row.className = 'ob-slash-option';
          row.id = popover.id+'-option-'+currentIdx;
          if (currentIdx === nextIdx) input.setAttribute('aria-activedescendant',row.id);
          row.setAttribute('role', 'row');
          row.setAttribute('aria-selected', currentIdx === popoverState.activeIndex ? 'true' : 'false');
          row.dataset.slashGroup = sec.key;
          row.dataset.slashSlug = item.slug;

          var mainBtn = doc.createElement('button');
          mainBtn.type = 'button';
          mainBtn.className = 'ob-slash-option-main';
          mainBtn.tabIndex = -1;
          var slugSpan = doc.createElement('span');
          slugSpan.className = 'ob-slash-option-slug';
          slugSpan.textContent = '/' + item.slug;
          mainBtn.append(slugSpan);
          if (item.name && item.name !== item.slug){
            var nameSpan = doc.createElement('span');
            nameSpan.className = 'ob-slash-option-name';
            nameSpan.textContent = item.name;
            mainBtn.append(nameSpan);
          }
          if (item.summary){
            var descSpan = doc.createElement('span');
            descSpan.className = 'ob-slash-option-desc';
            descSpan.textContent = item.summary;
            mainBtn.append(descSpan);
          }
          mainBtn.addEventListener('mousedown', function(ev){ ev.preventDefault(); });
          mainBtn.addEventListener('click', function(){ selectPopoverItem(entry); });
          var primaryCell=doc.createElement('div');
          primaryCell.className='ob-slash-primary-cell';
          primaryCell.setAttribute('role','gridcell');
          primaryCell.append(mainBtn);
          row.append(primaryCell);
          var extraCell=doc.createElement('div');
          extraCell.className='ob-slash-extra-cell';
          extraCell.setAttribute('role','gridcell');
          if (sec.key === 'enabled'){
            var badge = doc.createElement('span');
            badge.className = 'ob-slash-option-badge';
            badge.textContent = skillSourceBadgeInfo(item, tr).label;
            extraCell.append(badge);
            row.append(extraCell);
          } else if (sec.key === 'pool' && typeof bridge?.attachBotLocalSkill === 'function'){
            var bindBtn = doc.createElement('button');
            bindBtn.type = 'button';
            bindBtn.className = 'ob-slash-option-bind';
            bindBtn.textContent = '+';
            bindBtn.tabIndex = -1;
            if(bindingByBot.get(botId)?.has(item.slug)){
              bindBtn.disabled=true;
              bindBtn.setAttribute('aria-busy','true');
            }
            bindBtn.title = tr('绑定到此 Bot 长期可用', 'Attach permanently to this Bot')+' · Alt+→';
            bindBtn.setAttribute('aria-keyshortcuts','Alt+ArrowRight');
            bindBtn.addEventListener('keydown',function(ev){
              if(ev.isComposing||ev.keyCode===229||(ev.key!=='Escape'&&ev.key!=='ArrowLeft'))return;
              ev.preventDefault();ev.stopPropagation();input.focus({preventScroll:true});
            });
            bindBtn.addEventListener('blur',onBlur);
            bindBtn.setAttribute('aria-label', tr('绑定本机技能 ' + item.name + ' 到此 Bot', 'Attach local skill ' + item.name + ' to this Bot'));
            bindBtn.addEventListener('mousedown', function(ev){ ev.preventDefault(); ev.stopPropagation(); });
            bindBtn.addEventListener('click', function(ev){
              ev.stopPropagation();
              if(doc.activeElement===bindBtn)input.focus({preventScroll:true});
              void promotePoolSkill(bot, item, bindBtn);
            });
            extraCell.append(bindBtn);
            row.append(extraCell);
          }
          popover.append(row);
        });
      });
    }

    function consumeExplicitSkills(botId, text){
      var bot = getActiveBot();
      var targetId = String(botId || bot?.id || '');
      var capsules = targetId ? getSelectedSkills(targetId) : [];
      var targetBotObj = bot && String(bot.id) === targetId ? bot : null;
      var known = targetBotObj && cacheByBot.has(targetId) ? knownSlugsForBot(targetBotObj) : null;
      var parsedFromText = extractExplicitSlashTokens(text, known);
      var out = [];
      var seen = new Set();
      capsules.forEach(function(item){
        var slug = String(item?.slug || '').trim().slice(0, 120);
        if (!slug || seen.has(slug) || out.length >= 10) return;
        seen.add(slug);
        out.push(slug);
      });
      parsedFromText.forEach(function(slug){
        var s = String(slug || '').trim().slice(0, 120);
        if (!s || seen.has(s) || out.length >= 10) return;
        seen.add(s);
        out.push(s);
      });
      if (targetId && selectedByBot.has(targetId)){
        selectedByBot.delete(targetId);
        renderSelectedCapsules();
      }
      return out;
    }

    function onInput(){
      clearTimeout(blurTimer);
      skillFeedback();
      renderPopover();
    }
    function onFocus(){
      clearTimeout(blurTimer);
      var bot = getActiveBot();
      if (bot && bot.id){
        if (String(bot.id) !== lastBotId){
          lastBotId = String(bot.id);
          renderSelectedCapsules();
        }
        void ensureSkillsLoaded(bot, false);
      }
    }
    function onBlur(){
      clearTimeout(blurTimer);
      blurTimer = setTimeout(function(){
        var activeEl = doc.activeElement;
        if (activeEl===input || (activeEl && (popover.contains(activeEl) || capsulesBar.contains(activeEl)))) return;
        closePopover();
      }, 120);
    }
    function onKeyUp(ev){
      if (['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].indexOf(ev.key) >= 0) return;
      renderPopover();
    }
    function onClick(){
      renderPopover();
    }
    function onKeyDown(ev){
      if (ev.isComposing || ev.keyCode === 229) return;
      if (!popoverState.open) {
        if(ev.key==='Escape')waitingForSuggestions='';
        return;
      }
      if (ev.key === 'Escape'){
        ev.preventDefault();
        ev.stopImmediatePropagation();
        closePopover();
        return;
      }
      if (!popoverState.items.length) return;
      // Keep the caret in the editor for normal word navigation. The shortcut
      // only moves focus, never attaches a skill without an explicit action.
      if (ev.key==='ArrowRight' && ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey &&
          input.selectionStart===input.value.length && input.selectionEnd===input.value.length){
        var bind=popover.querySelector('.ob-slash-option[aria-selected="true"] .ob-slash-option-bind:not(:disabled)');
        if(bind){
          ev.preventDefault();ev.stopImmediatePropagation();
          bind.focus();
        }
        return;
      }
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp'){
        ev.preventDefault();
        ev.stopImmediatePropagation();
        var count = popoverState.items.length;
        popoverState.activeIndex = (popoverState.activeIndex + (ev.key === 'ArrowDown' ? 1 : count - 1)) % count;
        updateSelectionVisuals();
        return;
      }
      if ((ev.key === 'Enter' && !ev.shiftKey) || ev.key === 'Tab'){
        ev.preventDefault();
        ev.stopImmediatePropagation();
        selectPopoverItem(popoverState.items[popoverState.activeIndex] || popoverState.items[0]);
      }
    }
    function onSkillsChanged(ev){
      var detail = ev && ev.detail;
      if (!detail || !detail.botId || detail.source === 'slash-popover') return;
      var bot = getActiveBot();
      if (detail.data && detail.data.layers){
        var targetBot = bot && String(bot.id) === String(detail.botId) ? bot : { id: detail.botId };
        cacheByBot.set(String(detail.botId), {
          raw: detail.data,
          data: normalizeSkillsSnapshot(detail.data, targetBot),
          fetchedAt: Date.now(),
          seq: ++fetchSeq
        });
      } else {
        cacheByBot.delete(String(detail.botId));
        if (bot && String(bot.id) === String(detail.botId)){
          void ensureSkillsLoaded(bot, true);
        }
      }
      if (popoverState.open && bot && String(bot.id) === String(detail.botId)){
        renderPopover();
      }
    }

    input.addEventListener('input', onInput);
    input.addEventListener('click', onClick);
    input.addEventListener('focus', onFocus);
    input.addEventListener('blur', onBlur);
    input.addEventListener('keyup', onKeyUp);
    input.addEventListener('keydown', onKeyDown, true);
    global.addEventListener('openbot:bot-skills-changed', onSkillsChanged);

    function refreshSkills(force){
      var bot = getActiveBot();
      var nextId = bot && bot.id ? String(bot.id) : '';
      if (nextId !== lastBotId){
        lastBotId = nextId;
        closePopover();
      }
      renderSelectedCapsules();
      if (bot && bot.id){
        return ensureSkillsLoaded(bot, force === true);
      }
      return Promise.resolve(null);
    }

    function destroy(){
      if (disposed) return;
      disposed = true;
      clearTimeout(blurTimer);
      input.removeEventListener('input', onInput);
      input.removeEventListener('click', onClick);
      input.removeEventListener('focus', onFocus);
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('keyup', onKeyUp);
      input.removeEventListener('keydown', onKeyDown, true);
      global.removeEventListener('openbot:bot-skills-changed', onSkillsChanged);
      delete input.__openbotSlashCleanup;
      closePopover();
      feedback.remove();
      popover.remove();
      capsulesBar.remove();
      if (sharedSlashState.activeController === controller) sharedSlashState.activeController = null;
    }
    input.__openbotSlashCleanup = destroy;

    var controller = {
      destroy: destroy,
      refreshSkills: refreshSkills,
      close: closePopover,
      getSelectedSkills: getSelectedSkills,
      consumeExplicitSkills: consumeExplicitSkills,
      clearSelectedSkills: clearSelectedSkills,
      renderSelectedCapsules: renderSelectedCapsules
    };
    sharedSlashState.activeController = controller;
    renderSelectedCapsules();
    return controller;
  }

  function renderSkillReceipt(bodyEl, message, opts){
    if (!bodyEl || !message || typeof message !== 'object') return false;
    opts = opts || {};
    var tr = typeof opts.tr === 'function' ? opts.tr : function(zh){ return zh; };
    var doc = bodyEl.ownerDocument || document;
    Array.prototype.forEach.call(bodyEl.querySelectorAll('.ob-skill-receipt-wrap'), function(el){ el.remove(); });
    var receipts = Array.isArray(message.skillReceipts) ? message.skillReceipts : [];
    var advisories = Array.isArray(message.skillCapabilityAdvisories) ? message.skillCapabilityAdvisories : [];
    if (!receipts.length && !advisories.length) return false;

    var wrap = doc.createElement('div');
    wrap.className = 'ob-skill-receipt-wrap';

    if (receipts.length){
      var row = doc.createElement('div');
      row.className = 'ob-skill-receipts';
      row.setAttribute('role', 'note');
      row.setAttribute('aria-label', tr('本轮技能回执', 'Skill receipt for this turn'));
      receipts.forEach(function(r){
        var pillText = formatReceiptPillText(r, tr);
        if (!pillText) return;
        var pill = doc.createElement('span');
        pill.className = 'ob-skill-receipt-pill';
        if (r && r.slug) pill.dataset.skillSlug = String(r.slug);
        if (r && (r.mode || r.invocation)) pill.dataset.skillMode = String(r.mode || r.invocation);
        pill.textContent = pillText;
        row.append(pill);
      });
      if (row.childElementCount > 0) wrap.append(row);
    }

    advisories.forEach(function(advisory){
      var msgText = formatAdvisoryText(advisory, tr);
      if (!msgText) return;
      var banner = doc.createElement('div');
      banner.className = 'ob-skill-advisory';
      banner.setAttribute('role', 'note');
      if (advisory && advisory.slug) banner.dataset.advisorySlug = String(advisory.slug);
      var p = doc.createElement('p');
      p.className = 'ob-skill-advisory-text';
      p.textContent = msgText;
      var actions = doc.createElement('div');
      actions.className = 'ob-skill-advisory-actions';
      var continueBtn = doc.createElement('button');
      continueBtn.type = 'button';
      continueBtn.className = 'ob-skill-advisory-btn';
      continueBtn.dataset.skillAdvisoryAction = 'continue-text';
      continueBtn.textContent = tr('按文字参考继续', 'Continue as text guidance');
      continueBtn.addEventListener('click', function(){
        banner.hidden = true;
        banner.dataset.acknowledged = 'true';
        if (typeof opts.onContinue === 'function') opts.onContinue(advisory, message, bodyEl);
      });
      var delegateBtn = doc.createElement('button');
      delegateBtn.type = 'button';
      delegateBtn.className = 'ob-skill-advisory-btn is-primary';
      delegateBtn.dataset.skillAdvisoryAction = 'delegate-local';
      delegateBtn.textContent = tr('转给本机可执行 Bot', 'Delegate to local executable Bot');
      delegateBtn.addEventListener('click', function(){
        if (typeof opts.onDelegateBot === 'function') opts.onDelegateBot(advisory, message, bodyEl);
      });
      actions.append(continueBtn, delegateBtn);
      banner.append(p, actions);
      wrap.append(banner);
    });

    if (!wrap.childElementCount) return false;
    bodyEl.prepend(wrap);
    return true;
  }

  global.OpenBotBotWorkbenchPane=Object.freeze({mount:mount});
  global.OpenBotSlashSkills=Object.freeze({
    attachComposer: createSlashSkillsController,
    consumeExplicitSkills: function(botId, text){
      if (sharedSlashState.activeController){
        return sharedSlashState.activeController.consumeExplicitSkills(botId, text);
      }
      return extractExplicitSlashTokens(text, null);
    },
    renderSkillReceipt: renderSkillReceipt,
    parseSlashQuery: parseSlashQuery,
    extractExplicitSlashTokens: extractExplicitSlashTokens
  });
})(window);
