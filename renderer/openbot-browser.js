/*
 * OpenBot browser workbench.
 *
 * The renderer owns the toolbar and the read-only preview.  The main process
 * owns the BrowserWindow/WebContentsView and decides whether a command is
 * allowed.  In particular, this module never receives or forwards a file
 * path: uploads are identified by the artifact id returned by the native
 * picker.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(null, true);
  else root.OpenBotBrowser = factory(root, false);
}(typeof window !== 'undefined' ? window : this, function (root, isModule) {
  'use strict';

  var hasDocument = !isModule && root && root.document;

  function asString(value) { return value == null ? '' : String(value); }
  function esc(value) {
    return asString(value).replace(/[&<>"']/g, function (ch) {
      return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[ch];
    });
  }
  function firstString() {
    for (var i = 0; i < arguments.length; i++) {
      if (arguments[i] != null && asString(arguments[i]).trim()) return asString(arguments[i]).trim();
    }
    return '';
  }
  function icon(name) {
    var path = {
      back:'<path d="m14 5-7 7 7 7"/><path d="M7 12h11"/>',
      forward:'<path d="m10 5 7 7-7 7"/><path d="M17 12H6"/>',
      reload:'<path d="M19 12a7 7 0 1 1-2.05-4.95"/><path d="M19 5v5h-5"/>',
      plus:'<path d="M12 5v14M5 12h14"/>',
      close:'<path d="m6 6 12 12M18 6 6 18"/>',
      upload:'<path d="M12 15V4"/><path d="m8 8 4-4 4 4"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>',
      download:'<path d="M12 4v11"/><path d="m8 11 4 4 4-4"/><path d="M5 19h14"/>'
    }[name] || '';
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';
  }

  function normalizeTabs(value) {
    if (!Array.isArray(value)) return [];
    return value.map(function (tab, index) {
      tab = tab && typeof tab === 'object' ? tab : {};
      // Prefer the stable page id returned by the node browser. Renderer-only
      // fallbacks must not replace it, or subsequent tab commands can target
      // the wrong page after a state refresh.
      var id = firstString(tab.pageId, tab.id, tab.tabId, tab.ref, tab.reference);
      if (!id) id = 'tab-' + index;
      return {
        id: id,
        title: firstString(tab.title, tab.name, tab.url) || '新标签页',
        url: firstString(tab.url, tab.href),
        active: tab.active === true || tab.selected === true
      };
    });
  }

  function normalizeFiles(value) {
    if (!Array.isArray(value)) return [];
    return value.map(function (file, index) {
      file = file && typeof file === 'object' ? file : {};
      var artifactId = firstString(file.artifactId, file.id, file.ref, file.fileId);
      if (!artifactId) artifactId = 'artifact-' + index;
      return {
        artifactId: artifactId,
        name: firstString(file.name, file.filename, file.title) || '浏览器文件',
        kind: firstString(file.kind, file.mimeType, file.type),
        direction: firstString(file.direction),
        status: firstString(file.status),
        size: file.bytes !== undefined ? file.bytes : file.size,
        downloadable: firstString(file.direction) === 'download' && firstString(file.status) === 'ready'
      };
    });
  }

  function targetOptionsForState(state) {
    state = state && typeof state === 'object' ? state : {};
    var target = {};
    ['hostId', 'screenDriverId', 'screenId', 'generation', 'inputRevision'].forEach(function (key) {
      var value = state[key];
      // A fresh renderer state carries zero-valued revision defaults, while
      // an unopened ScreenManager has no inputRevision field at all. Do not
      // turn that harmless default into a stale-screen assertion on the
      // initial browser state read. Once a session is running, zero is a
      // valid revision and must be forwarded for concurrency checks.
      if (!state.running && (key === 'generation' || key === 'inputRevision') && Number(value) === 0) return;
      if (value !== undefined && value !== null && value !== '') target[key] = value;
    });
    return target;
  }

  function clipBounds(rect, viewportWidth, viewportHeight) {
    if (!rect || typeof rect !== 'object') return null;
    var width = Math.max(1, Number(viewportWidth) || 1);
    var height = Math.max(1, Number(viewportHeight) || 1);
    var left = Math.max(0, Number(rect.left) || 0);
    var top = Math.max(0, Number(rect.top) || 0);
    var right = Math.min(width, Number(rect.right) || 0);
    var bottom = Math.min(height, Number(rect.bottom) || 0);
    if (right <= left || bottom <= top) return null;
    return {
      x:Math.round(left),
      y:Math.round(top),
      width:Math.max(1, Math.round(right - left)),
      height:Math.max(1, Math.round(bottom - top))
    };
  }

  function statusObject(raw) {
    if (!raw || typeof raw !== 'object') return {};
    if (raw.status && typeof raw.status === 'object') return raw.status;
    if (raw.browser && typeof raw.browser === 'object') return raw.browser;
    return raw;
  }

  function previewFrom(raw) {
    var status = statusObject(raw);
    var shot = status.shot && typeof status.shot === 'object' ? status.shot : {};
    var preview = status.preview && typeof status.preview === 'object' ? status.preview : {};
    return firstString(
      raw.previewDataUrl, raw.dataUrl, raw.screenshot,
      status.previewDataUrl, status.dataUrl, status.screenshot,
      shot.dataUrl, shot.image, preview.dataUrl, preview.image,
      raw.image && (raw.image.dataUrl || raw.image.url),
      status.image && (status.image.dataUrl || status.image.url)
    );
  }

  function normalizeState(raw, fallback) {
    var source = statusObject(raw);
    var base = fallback && typeof fallback === 'object' ? fallback : {};
    var tabs = Array.isArray(raw && raw.tabs) ? raw.tabs : source.tabs;
    var files = Array.isArray(raw && raw.files) ? raw.files : source.files;
    var dialog = raw && raw.dialog !== undefined ? raw.dialog : source.dialog;
    var location = firstString(source.executionLocation, source.location, source.target, base.executionLocation);
    var remote = source.remote === true || raw && raw.remote === true || base.remote === true || location === 'node' || location === 'cloud' || location === 'remote';
    var running = source.running !== undefined ? !!source.running : (base.running !== undefined ? !!base.running : true);
    var owner = source.owner === 'human' || source.owner === 'agent' ? source.owner : (base.owner === 'human' ? 'human' : 'agent');
    var url = firstString(source.url, source.href, source.address, base.url);
    var title = firstString(source.title, source.pageTitle, base.title);
    var tabList = normalizeTabs(tabs);
    var activeTabId = firstString(source.activeTabId, source.activeTab, base.activeTabId);
    if (!activeTabId && tabList.length) {
      var active = tabList.filter(function (tab) { return tab.active; })[0];
      activeTabId = active ? active.id : tabList[0].id;
    }
    if (!url && activeTabId) {
      var activeTab = tabList.filter(function (tab) { return tab.id === activeTabId; })[0];
      if (activeTab) url = activeTab.url;
    }
    var state = {
      botId: firstString(source.botId, raw && raw.botId, base.botId),
      running: running,
      owner: owner,
      remote: remote,
      location: location,
      url: url,
      title: title,
      tabs: tabList.length ? tabList : normalizeTabs(base.tabs),
      activeTabId: activeTabId || base.activeTabId || '',
      files: normalizeFiles(files).length ? normalizeFiles(files) : normalizeFiles(base.files),
      dialog: dialog || null,
      previewDataUrl: previewFrom(raw) || base.previewDataUrl || '',
      embedded: raw && raw.embedded !== undefined ? !!raw.embedded : !!base.embedded,
      error: firstString(raw && raw.error, raw && raw.message && raw.ok === false ? raw.message : '', source.error, source.lastError, base.error),
      notice: firstString(source.notice, raw && raw.notice, base.notice),
      hostId: firstString(source.hostId, raw && raw.hostId, base.hostId),
      screenDriverId: firstString(source.screenDriverId, raw && raw.screenDriverId, base.screenDriverId),
      screenId: firstString(source.screenId, raw && raw.screenId, base.screenId),
      generation: source.generation !== undefined ? source.generation : (raw && raw.generation !== undefined ? raw.generation : base.generation),
      inputRevision: source.inputRevision !== undefined ? source.inputRevision : (raw && raw.inputRevision !== undefined ? raw.inputRevision : base.inputRevision),
      previewWidth: Number(source.width || source.previewWidth || (source.shot && source.shot.width) || base.previewWidth || 0) || 0,
      previewHeight: Number(source.height || source.previewHeight || (source.shot && source.shot.height) || base.previewHeight || 0) || 0,
      controlState: base.controlState || '',
      loading: base.loading === true,
      updatedAt: Date.now()
    };
    if (!state.title && state.url) state.title = state.url;
    if (!state.running && !state.previewDataUrl && !state.url) state.embedded = false;
    return state;
  }

  function normalizeAddress(value) {
    var text = asString(value).trim();
    if (!text) return { ok:false, message:'先输入网页地址' };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'https://' + text;
    try {
      var url = new URL(text);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok:false, message:'只支持 http 或 https 地址' };
      return { ok:true, url:url.href };
    } catch (_) {
      return { ok:false, message:'网页地址格式不正确' };
    }
  }

  function commandPayload(type, values) {
    var command = { type:type };
    if (values && typeof values === 'object') Object.keys(values).forEach(function (key) {
      if (values[key] !== undefined) command[key] = values[key];
    });
    return command;
  }

  function browserMarkup(options) {
    options = options || {};
    var bot = options.bot || {};
    var state = normalizeState(options.state, { botId:bot.id, owner:'agent', running:false, executionLocation:bot.executionLocation, remote:bot.executionLocation === 'node' });
    var firstTab = state.tabs[0];
    var url = state.url || (firstTab && firstTab.url) || '';
    return '<section class="ob-browser-workbench" data-openbot-browser data-bot-id="' + esc(bot.id || state.botId) + '" aria-label="内置浏览器" aria-busy="false">'
      + '<div class="ob-browser-head">'
      +   '<div class="ob-browser-heading"><div class="ob-browser-title">内置浏览器</div><div class="ob-browser-subtitle" data-browser-subtitle>每个 Bot 使用自己的浏览器会话；网页任务优先在这里执行</div></div>'
      +   '<div class="ob-browser-runtime"><span class="ob-browser-runtime-mark" data-browser-runtime-mark></span><span data-browser-runtime-label>本机</span><span aria-hidden="true">·</span><span data-browser-state-label>Bot 控制</span></div>'
      + '</div>'
      + '<div class="ob-browser-toolbar" role="toolbar" aria-label="浏览器导航">'
      +   '<button type="button" class="ob-browser-icon-button" data-browser-command="back" aria-label="后退" title="后退">' + icon('back') + '</button>'
      +   '<button type="button" class="ob-browser-icon-button" data-browser-command="forward" aria-label="前进" title="前进">' + icon('forward') + '</button>'
      +   '<input class="ob-browser-address" data-browser-address aria-label="网页地址" autocomplete="url" spellcheck="false" placeholder="输入网页地址，按 Enter 打开" value="' + esc(url) + '">'
      +   '<button type="button" class="ob-browser-icon-button" data-browser-command="reload" aria-label="重新载入" title="重新载入">' + icon('reload') + '</button>'
      +   '<button type="button" class="ob-browser-action" data-browser-upload>' + icon('upload') + '<span>上传</span></button>'
      + '</div>'
      + '<div class="ob-browser-tabs" data-browser-tabs role="tablist" aria-label="浏览器标签页"></div>'
      + '<div class="ob-browser-stage" data-browser-stage>'
      +   '<div class="ob-browser-preview" data-browser-preview data-readonly="true"><div class="ob-browser-preview-image" data-browser-preview-image role="img" aria-label="浏览器只读预览" hidden></div><div class="ob-browser-empty" data-browser-empty><strong>还没有浏览器会话</strong><span data-browser-empty-copy>输入地址后，Bot 会在自己的隔离浏览器里打开网页。</span></div><span class="ob-browser-preview-note" data-browser-preview-note hidden>Bot 控制 · 只读预览</span></div>'
      +   '<div class="ob-browser-embed-host" data-browser-embed-host hidden aria-label="人工接管后的浏览器页面"></div>'
      +   '<div class="ob-browser-dialog" data-browser-dialog hidden><div class="ob-browser-dialog-copy"><strong>网页需要确认</strong><span data-browser-dialog-message></span></div><div class="ob-browser-dialog-actions"><button type="button" class="ob-browser-action" data-browser-dialog-reject>取消</button><button type="button" class="ob-browser-action primary" data-browser-dialog-accept>允许</button></div></div>'
      + '</div>'
      + '<div class="ob-browser-foot">'
      +   '<div class="ob-browser-foot-note" data-browser-foot-note>网页任务由 Bot 执行；你可以随时接管同一浏览器会话。</div>'
      +   '<div class="ob-browser-error" data-browser-error hidden role="status" aria-live="polite"></div>'
      +   '<div class="ob-browser-remote-input" data-browser-remote-input hidden><input type="text" data-browser-remote-field aria-label="发送到远程浏览器" placeholder="接管后输入到远程浏览器"><button type="button" class="ob-browser-action" data-browser-remote-send>发送</button></div>'
      +   '<div class="ob-browser-controls">'
      +     '<button type="button" class="ob-browser-action" data-browser-watch>刷新预览</button>'
      +     '<button type="button" class="ob-browser-action primary" data-browser-takeover>接管浏览器</button>'
      +     '<button type="button" class="ob-browser-action" data-browser-return hidden>交还 Bot</button>'
      +     '<button type="button" class="ob-browser-action ob-browser-fallback" data-browser-fallback hidden>浏览器画面操作</button>'
      +   '</div>'
      + '</div>'
      + '<div class="ob-browser-files" data-browser-files><div class="ob-browser-files-head"><span class="ob-browser-files-title">浏览器文件</span><span class="ob-browser-files-count" data-browser-files-count></span></div><div class="ob-browser-file-list" data-browser-file-list></div></div>'
      + '</section>';
  }

  function mount(host, options) {
    options = options || {};
    if (!hasDocument || !host || !host.querySelector) return { refresh:function () { return Promise.resolve(); }, destroy:function () {} };
    var bot = options.bot || {};
    var botId = firstString(options.botId, bot.id, host.getAttribute('data-bot-id'));
    var bridge = options.bridge || root.grokbot || null;
    var state = normalizeState(options.state, { botId:botId, owner:'agent', running:false, executionLocation:bot.executionLocation, remote:bot.executionLocation === 'node' });
    var epoch = 0;
    var destroyed = false;
    var pollTimer = 0;
    var pollBusy = false;
    var embedBusy = false;
    var embedQueued = false;
    var embedRequest = 0;
    var embedWanted = false;
    var resizeFrame = 0;
    var resizeObserver = null;
    var overlayObserver = null;
    var unsubscribers = [];
    var onWindowResize = null;
    var onScroll = null;
    var onVisibility = null;
    var refs = {
      address:host.querySelector('[data-browser-address]'),
      tabs:host.querySelector('[data-browser-tabs]'),
      stage:host.querySelector('[data-browser-stage]'),
      preview:host.querySelector('[data-browser-preview]'),
      image:host.querySelector('[data-browser-preview-image]'),
      empty:host.querySelector('[data-browser-empty]'),
      emptyCopy:host.querySelector('[data-browser-empty-copy]'),
      previewNote:host.querySelector('[data-browser-preview-note]'),
      embed:host.querySelector('[data-browser-embed-host]'),
      dialog:host.querySelector('[data-browser-dialog]'),
      dialogMessage:host.querySelector('[data-browser-dialog-message]'),
      error:host.querySelector('[data-browser-error]'),
      subtitle:host.querySelector('[data-browser-subtitle]'),
      runtimeMark:host.querySelector('[data-browser-runtime-mark]'),
      runtimeLabel:host.querySelector('[data-browser-runtime-label]'),
      stateLabel:host.querySelector('[data-browser-state-label]'),
      footNote:host.querySelector('[data-browser-foot-note]'),
      watch:host.querySelector('[data-browser-watch]'),
      takeover:host.querySelector('[data-browser-takeover]'),
      returnButton:host.querySelector('[data-browser-return]'),
      fallback:host.querySelector('[data-browser-fallback]'),
      files:host.querySelector('[data-browser-files]'),
      filesCount:host.querySelector('[data-browser-files-count]'),
      fileList:host.querySelector('[data-browser-file-list]'),
      remoteInput:host.querySelector('[data-browser-remote-input]'),
      remoteField:host.querySelector('[data-browser-remote-field]'),
      remoteSend:host.querySelector('[data-browser-remote-send]')
    };

    function isHuman() { return state.owner === 'human'; }
    function hasSession() { return !!(state.running || state.url || state.tabs.length || state.previewDataUrl); }
    function getCommandApi() { return bridge && typeof bridge.browserCommand === 'function' ? bridge.browserCommand : null; }
    function errorMessage(value, fallback) {
      var code = firstString(value && value.code, value && value.errorCode);
      if (code === 'BROWSER_DOM_UNAVAILABLE' || code === 'NODE_BROWSER_UPGRADE_REQUIRED') return '当前节点未提供新版浏览器能力，请升级节点';
      return firstString(value && value.message, value && value.error, value) || fallback || '浏览器操作没有完成';
    }
    function callCommand(command) {
      var api = getCommandApi();
      if (!api) return Promise.reject(new Error('当前桌面版还没有内置浏览器接口'));
      try { return Promise.resolve(api.call(bridge, botId, command, targetOptions())); }
      catch (e) { return Promise.reject(e); }
    }
    function targetOptions() {
      return targetOptionsForState(state);
    }
    function callLegacy(name, args) {
      if (!bridge || typeof bridge[name] !== 'function') return Promise.reject(new Error('当前桌面版还没有 ' + name + ' 接口'));
      try { return Promise.resolve(bridge[name].apply(bridge, args || [])); }
      catch (e) { return Promise.reject(e); }
    }
    function applyResult(result) {
      if (!result || typeof result !== 'object') return state;
      if (result.ok === false) throw new Error(errorMessage(result, '浏览器操作失败'));
      var next = normalizeState(result, state);
      Object.keys(next).forEach(function (key) { state[key] = next[key]; });
      if (result.status && typeof result.status === 'object') {
        var status = normalizeState(result.status, state);
        Object.keys(status).forEach(function (key) { state[key] = status[key]; });
      }
      render();
      return state;
    }
    function setError(message) {
      state.error = asString(message || '');
      if (refs.error) {
        refs.error.textContent = state.error;
        refs.error.hidden = !state.error;
      }
      render();
    }
    function setBusy(value) {
      state.loading = !!value;
      host.setAttribute('aria-busy', state.loading ? 'true' : 'false');
      render();
    }
    function visibleElement(selector) {
      var element = root.document.querySelector(selector);
      return !!(element && !element.classList.contains('hidden') && !element.hasAttribute('hidden') && element.getAttribute('aria-hidden') !== 'true');
    }
    function embedBlocked() {
      var space = root.document.getElementById('space-view');
      if (space && (space.classList.contains('hidden') || space.hasAttribute('hidden'))) return true;
      return ['#modal-mask', '#set-mask', '#ctx-mask', '#agent-mask', '#task-mask', '#node-mask', '#org-drawer'].some(visibleElement);
    }
    function canEmbed() { return !root.document.hidden && !embedBlocked(); }
    function currentBounds() {
      var rect = refs.embed && refs.embed.getBoundingClientRect ? refs.embed.getBoundingClientRect() : refs.stage.getBoundingClientRect();
      var viewportWidth = Math.max(1, Number(root.innerWidth || (root.document.documentElement && root.document.documentElement.clientWidth) || 1));
      var viewportHeight = Math.max(1, Number(root.innerHeight || (root.document.documentElement && root.document.documentElement.clientHeight) || 1));
      return clipBounds(rect, viewportWidth, viewportHeight);
    }
    function embed(visible) {
      if (!bridge || typeof bridge.browserEmbed !== 'function' || !botId) return Promise.resolve();
      if (visible && !canEmbed()) visible = false;
      var bounds = visible ? currentBounds() : null;
      if (visible && !bounds) visible = false;
      var request = ++embedRequest;
      if (!visible) {
        state.embedded = false;
        render();
      }
      if (embedBusy && visible) {
        embedQueued = true;
        return Promise.resolve(state);
      }
      embedBusy = true;
      var payload = { visible:!!visible, bounds:bounds || { x:0, y:0, width:1, height:1 } };
      Object.assign(payload, targetOptions());
      var pending;
      try { pending = Promise.resolve(bridge.browserEmbed(botId, payload)); }
      catch (e) { pending = Promise.reject(e); }
      return pending.then(function (result) {
        if (destroyed || request !== embedRequest) return result;
        if (result && result.ok === false) throw new Error(errorMessage(result, '浏览器页面没有切换到工作区'));
        state.embedded = !!visible;
        render();
        return result;
      }).catch(function (error) {
        if (!destroyed && request === embedRequest) {
          state.embedded = false;
          if (visible) setError(errorMessage(error, '浏览器页面没有切换到工作区'));
        }
        return null;
      }).then(function (result) {
        embedBusy = false;
        if (embedQueued && !destroyed) {
          embedQueued = false;
          syncEmbed();
        }
        return result;
      });
    }
    function syncEmbed() {
      if (destroyed) return Promise.resolve();
      var wanted = isHuman() && embedWanted && canEmbed();
      if (wanted === !!state.embedded && !embedBusy) return Promise.resolve(state);
      return embed(wanted);
    }
    function scheduleEmbed() {
      if (resizeFrame) return;
      resizeFrame = root.requestAnimationFrame ? root.requestAnimationFrame(function () { resizeFrame = 0; if (isHuman() && embedWanted) syncEmbed(); }) : setTimeout(function () { resizeFrame = 0; if (isHuman() && embedWanted) syncEmbed(); }, 0);
    }
    function renderTabs() {
      if (!refs.tabs) return;
      refs.tabs.replaceChildren();
      state.tabs.forEach(function (tab) {
        var button = root.document.createElement('div');
        button.className = 'ob-browser-tab';
        button.setAttribute('role', 'tab');
        button.setAttribute('tabindex', '0');
        button.setAttribute('aria-selected', tab.id === state.activeTabId ? 'true' : 'false');
        button.dataset.browserTab = tab.id;
        button.title = tab.url || tab.title;
        var label = root.document.createElement('span');
        label.className = 'ob-browser-tab-label';
        label.textContent = tab.title || '新标签页';
        var close = root.document.createElement('span');
        close.className = 'ob-browser-tab-close';
        close.setAttribute('role', 'button');
        close.setAttribute('tabindex', '0');
        close.setAttribute('aria-label', '关闭 ' + (tab.title || '此标签页'));
        close.innerHTML = icon('close');
        close.addEventListener('click', function (event) { event.stopPropagation(); runCommand('close-tab', { tabId:tab.id }); });
        close.addEventListener('keydown', function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); runCommand('close-tab', { tabId:tab.id }); } });
        button.append(label, close);
        button.addEventListener('click', function () { runCommand('tab', { tabId:tab.id }); });
        button.addEventListener('keydown', function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); runCommand('tab', { tabId:tab.id }); } });
        refs.tabs.append(button);
      });
      var add = root.document.createElement('button');
      add.type = 'button'; add.className = 'ob-browser-new-tab'; add.dataset.browserNewTab = 'true';
      add.setAttribute('aria-label', '新建标签页'); add.title = '新建标签页'; add.innerHTML = icon('plus');
      add.disabled = !isHuman() || state.loading;
      add.addEventListener('click', function () { runCommand('new-tab', {}); });
      refs.tabs.append(add);
    }
    function saveDownload(artifactId) {
      if (!bridge || typeof bridge.browserSaveDownload !== 'function') { setError('当前桌面版还没有下载文件接口'); return Promise.resolve(state); }
      setError(''); setBusy(true);
      var pending;
      try { pending = Promise.resolve(bridge.browserSaveDownload(botId, artifactId, targetOptions())); }
      catch (e) { pending = Promise.reject(e); }
      return pending.then(function (result) {
        if (result && result.ok === false) throw new Error(errorMessage(result, '下载文件失败'));
        state.notice = '文件已保存'; render(); return result;
      }).catch(function (error) { setError(errorMessage(error, '下载文件失败')); return state; })
        .then(function (result) { setBusy(false); return result || state; });
    }
    function renderFiles() {
      if (!refs.files || !refs.fileList) return;
      refs.fileList.replaceChildren();
      var files = state.files || [];
      refs.files.classList.toggle('has-files', files.length > 0);
      if (refs.filesCount) refs.filesCount.textContent = files.length ? files.length + ' 个' : '';
      files.forEach(function (file) {
        var row = root.document.createElement('div'); row.className = 'ob-browser-file-row';
        var name = root.document.createElement('span'); name.className = 'ob-browser-file-name'; name.textContent = file.name;
        var kind = root.document.createElement('span'); kind.className = 'ob-browser-file-kind';
        var statusLabel = { ready:'已就绪', pending:'处理中', failed:'失败' }[file.status] || '';
        kind.textContent = statusLabel || file.kind || (file.direction === 'upload' ? '附件' : '文件');
        row.append(name, kind);
        if (file.downloadable && file.status !== 'pending' && file.status !== 'failed') {
          var download = root.document.createElement('button'); download.type = 'button'; download.textContent = '下载'; download.setAttribute('aria-label', '下载 ' + file.name);
          download.addEventListener('click', function () { saveDownload(file.artifactId); });
          row.append(download);
        }
        refs.fileList.append(row);
      });
    }
    function render() {
      if (destroyed) return;
      host.dataset.owner = state.owner;
      host.dataset.location = state.remote ? 'cloud' : 'local';
      host.setAttribute('aria-busy', state.loading ? 'true' : 'false');
      var interactive = isHuman() && !state.loading;
      var has = hasSession();
      if (refs.address && document.activeElement !== refs.address) refs.address.value = state.url || '';
      if (refs.runtimeLabel) refs.runtimeLabel.textContent = state.remote ? '云端容器' : '本机';
      if (refs.stateLabel) refs.stateLabel.textContent = isHuman() ? '人工接管' : (state.error ? '浏览器异常' : (has ? 'Bot 控制' : '未启动'));
      if (refs.runtimeMark) { refs.runtimeMark.dataset.state = state.error ? 'error' : (state.loading ? 'loading' : (has ? 'ready' : 'idle')); }
      if (refs.subtitle) refs.subtitle.textContent = state.remote ? '浏览器在云端隔离容器中运行，预览与任务共用同一会话' : '网页任务优先在本机内置浏览器中执行；你可以随时接管同一会话';
      if (refs.footNote) refs.footNote.textContent = state.notice || (isHuman() ? (state.remote ? '你正在查看云端浏览器；输入和点击会沿用同一个远程会话。' : '你正在操作同一浏览器会话；交还 Bot 后会恢复只读预览。') : '网页任务由 Bot 执行；你可以随时接管同一浏览器会话。');
      if (refs.error) { refs.error.textContent = state.error || ''; refs.error.hidden = !state.error; }
      if (refs.image) {
        refs.image.hidden = !state.previewDataUrl;
        if (state.previewDataUrl) refs.image.style.backgroundImage = 'url("' + state.previewDataUrl.replace(/"/g, '%22') + '")';
      }
      if (refs.empty) refs.empty.hidden = !!state.previewDataUrl;
      if (refs.emptyCopy) refs.emptyCopy.textContent = state.error ? '预览暂时不可用，请稍后刷新或使用浏览器画面操作。' : (has ? '正在等待当前浏览器画面。点“刷新预览”读取最新状态。' : '输入地址后，Bot 会在自己的隔离浏览器里打开网页。');
      if (refs.previewNote) refs.previewNote.hidden = !state.previewDataUrl || isHuman() && state.embedded;
      if (refs.preview) { refs.preview.hidden = !!(isHuman() && state.embedded); refs.preview.dataset.readonly = isHuman() ? 'false' : 'true'; }
      if (refs.embed) refs.embed.hidden = !(isHuman() && state.embedded);
      if (refs.remoteInput) refs.remoteInput.hidden = !(isHuman() && state.remote);
      if (refs.remoteField) refs.remoteField.disabled = !(isHuman() && state.remote) || state.loading;
      if (refs.remoteSend) refs.remoteSend.disabled = !(isHuman() && state.remote) || state.loading;
      if (refs.watch) refs.watch.disabled = !has || state.loading;
      if (refs.takeover) { refs.takeover.hidden = isHuman(); refs.takeover.disabled = !has || state.loading; }
      if (refs.returnButton) { refs.returnButton.hidden = !isHuman(); refs.returnButton.disabled = state.loading; }
      if (refs.fallback) refs.fallback.hidden = typeof options.onFallback !== 'function' || (!state.remote && !state.error && !!getCommandApi());
      Array.prototype.forEach.call(host.querySelectorAll('[data-browser-command]'), function (button) {
        button.disabled = !interactive || !has;
      });
      if (refs.address) refs.address.disabled = !interactive && has;
      renderTabs(); renderFiles();
      var dialog = state.dialog && typeof state.dialog === 'object' ? state.dialog : null;
      if (refs.dialog) refs.dialog.hidden = !dialog;
      if (refs.dialogMessage && dialog) refs.dialogMessage.textContent = firstString(dialog.message, dialog.text, dialog.prompt) || '页面请求继续操作';
      if (refs.dialog) {
        var dialogButtons = refs.dialog.querySelectorAll('button');
        Array.prototype.forEach.call(dialogButtons, function (button) { button.disabled = !interactive || state.loading; });
      }
    }
    function capturePreview() {
      var name = typeof bridge.captureScreen === 'function' ? 'captureScreen' : (typeof bridge.screenCapture === 'function' ? 'screenCapture' : '');
      if (!name) return Promise.resolve();
      return callLegacy(name, [botId]).then(function (result) {
        if (!result || result.ok === false) throw new Error(errorMessage(result, '预览暂时不可用'));
        applyResult(result);
      });
    }
    function remoteAct(action) {
      if (!isHuman() || !state.remote) { setError('远程浏览器需要先接管'); return Promise.resolve(state); }
      var name = typeof bridge.actScreen === 'function' ? 'actScreen' : (typeof bridge.screenAct === 'function' ? 'screenAct' : '');
      if (!name) { setError('当前桌面版还没有远程输入接口'); return Promise.resolve(state); }
      return callLegacy(name, [botId, action, targetOptions()]).then(function (result) {
        if (result && result.ok === false) throw new Error(errorMessage(result, '远程输入没有生效'));
        return capturePreview();
      }).catch(function (error) { setError(errorMessage(error, '远程输入没有生效')); return state; });
    }
    function remoteSend() {
      var text = refs.remoteField ? refs.remoteField.value.trim() : '';
      if (!text) return;
      remoteAct({ type:'type', text:text }).then(function () {
        return remoteAct({ type:'key', key:'Enter' });
      }).then(function () { if (refs.remoteField) refs.remoteField.value = ''; });
    }
    function remoteClick(event) {
      if (!isHuman() || !state.remote || !state.previewDataUrl || !refs.image) return;
      var box = refs.image.getBoundingClientRect();
      if (!box.width || !box.height) return;
      var width = state.previewWidth || box.width;
      var height = state.previewHeight || box.height;
      var scale = Math.min(box.width / width, box.height / height);
      var drawnWidth = width * scale, drawnHeight = height * scale;
      var left = box.left + (box.width - drawnWidth) / 2, top = box.top + (box.height - drawnHeight) / 2;
      var x = Math.round((event.clientX - left) / scale);
      var y = Math.round((event.clientY - top) / scale);
      if (x < 0 || y < 0 || x > width || y > height) return;
      remoteAct({ type:'click', x:x, y:y });
    }
    function refresh(forceCapture) {
      var current = ++epoch;
      if (pollBusy) return Promise.resolve(state);
      pollBusy = true;
      var pending;
      if (getCommandApi()) pending = callCommand(commandPayload('state'));
      else if (bridge && typeof bridge.screenStatus === 'function') pending = callLegacy('screenStatus', [botId]);
      else pending = Promise.resolve(state);
      return pending.then(function (result) {
        if (destroyed || current !== epoch) return state;
        if (result && result.ok === false) throw new Error(errorMessage(result, '读取浏览器状态失败'));
        applyResult(result || {});
        // An unopened browser has a valid empty state but no screen frame to
        // capture. Calling the legacy capture endpoint here turns that normal
        // state into a misleading “虚拟屏幕还没启动” error.
        if (!hasSession()) return null;
        if (state.owner === 'human' && !state.remote && !state.embedded && bridge && typeof bridge.browserEmbed === 'function' && canEmbed()) {
          embedWanted = true; state.embedded = true; render();
          return embed(true).then(function () { return forceCapture || !state.previewDataUrl ? capturePreview() : null; });
        }
        if (forceCapture || !state.previewDataUrl) return capturePreview();
        return null;
      }).catch(function (error) {
        if (!destroyed && current === epoch) setError(errorMessage(error, '读取浏览器状态失败'));
        return null;
      }).then(function () {
        pollBusy = false;
        if (!destroyed) schedulePoll();
        return state;
      });
    }
    function schedulePoll() {
      clearTimeout(pollTimer); pollTimer = 0;
      if (destroyed || root.document.hidden) return;
      pollTimer = setTimeout(function () { refresh(false); }, 2200);
    }
    function commandWithResult(command) {
      if (!isHuman()) { setError('先接管浏览器后才能修改网页'); return Promise.resolve(state); }
      setError(''); setBusy(true);
      var current = ++epoch;
      return callCommand(command).then(function (result) {
        if (destroyed || current !== epoch) return state;
        applyResult(result || {});
        return refresh(true);
      }).catch(function (error) {
        if (!destroyed && current === epoch) setError(errorMessage(error, '浏览器操作失败'));
        return state;
      }).then(function (result) { setBusy(false); return result || state; });
    }
    function openAddress(value) {
      var parsed = normalizeAddress(value);
      if (!parsed.ok) { if (refs.address) refs.address.setAttribute('aria-invalid', 'true'); setError(parsed.message); return Promise.resolve(state); }
      if (refs.address) refs.address.removeAttribute('aria-invalid');
      if (!hasSession() || (bridge && !getCommandApi() && (bridge.openScreen || bridge.screenOpen))) {
        var openName = typeof bridge.openScreen === 'function' ? 'openScreen' : (typeof bridge.screenOpen === 'function' ? 'screenOpen' : '');
        if (!openName) { setError('当前桌面版还没有打开网页接口'); return Promise.resolve(state); }
        setError(''); setBusy(true); var current = ++epoch;
        return callLegacy(openName, [botId, parsed.url]).then(function (result) {
          if (destroyed || current !== epoch) return state;
          applyResult(result || { url:parsed.url, running:true });
          return refresh(true);
        }).catch(function (error) { if (!destroyed && current === epoch) setError(errorMessage(error, '网页没有打开')); return state; }).then(function (result) { setBusy(false); return result || state; });
      }
      var tabCommand = state.activeTabId
        ? commandPayload('tab', { tabId:state.activeTabId, url:parsed.url })
        : commandPayload('new-tab', { url:parsed.url });
      return commandWithResult(tabCommand);
    }
    function runCommand(type, values) {
      if (type === 'navigate') return openAddress(values && values.url);
      if (type === 'watch') return refresh(true);
      return commandWithResult(commandPayload(type, values));
    }
    function takeover() {
      if (!hasSession()) { setError('还没有打开的浏览器会话'); return Promise.resolve(state); }
      setError(''); setBusy(true); var current = ++epoch;
      var pending = bridge && typeof bridge.screenControl === 'function' ? callLegacy('screenControl', [botId, 'takeover', targetOptions()]) : (getCommandApi() ? callCommand(commandPayload('takeover')) : Promise.reject(new Error('当前桌面版还没有接管接口')));
      return pending.then(function (result) {
        if (destroyed || current !== epoch) return state;
        applyResult(result || { owner:'human' });
        state.owner = 'human'; state.embedded = true; embedWanted = true; render();
        return embed(true).then(function () { return refresh(false); });
      }).catch(function (error) { if (!destroyed && current === epoch) setError(errorMessage(error, '接管浏览器失败')); return state; }).then(function (result) { setBusy(false); return result || state; });
    }
    function returnToBot() {
      setError(''); setBusy(true); var current = ++epoch;
      embedWanted = false;
      var pending = bridge && typeof bridge.screenControl === 'function' ? callLegacy('screenControl', [botId, 'release', targetOptions()]) : (getCommandApi() ? callCommand(commandPayload('return')) : Promise.reject(new Error('当前桌面版还没有交还接口')));
      return embed(false).then(function () { return pending; }).then(function (result) {
        if (destroyed || current !== epoch) return state;
        applyResult(result || { owner:'agent', embedded:false });
        state.owner = 'agent'; state.embedded = false; render();
        return refresh(false);
      }).catch(function (error) { if (!destroyed && current === epoch) setError(errorMessage(error, '交还浏览器失败')); return state; }).then(function (result) { setBusy(false); return result || state; });
    }
    function upload() {
      if (!isHuman()) { setError('上传文件前请先接管浏览器'); return Promise.resolve(state); }
      if (!bridge || typeof bridge.browserSelectUpload !== 'function') { setError('当前桌面版还没有上传文件接口'); return Promise.resolve(state); }
      setError(''); setBusy(true);
      var pending;
      try { pending = Promise.resolve(bridge.browserSelectUpload(botId, targetOptions())); } catch (e) { pending = Promise.reject(e); }
      return pending.then(function (picked) {
        if (!picked || picked.canceled) return null;
        if (picked.ok === false) throw new Error(errorMessage(picked, '选择文件失败'));
        var artifactId = firstString(picked.artifactId, picked.fileId, picked.id, picked.ref);
        if (!artifactId) throw new Error('文件没有返回任务引用');
        var exists = (state.files || []).some(function (file) { return file.artifactId === artifactId; });
        if (!exists) state.files = [{ artifactId:artifactId, name:firstString(picked.name, picked.filename) || '浏览器上传附件', kind:'附件', direction:'upload', status:'已登记', downloadable:false }].concat(state.files || []);
        if (picked.files || picked.tabs || picked.status) applyResult(picked);
        state.notice = '已添加附件，交还 Bot 后可用于网页上传'; render();
        return refresh(false);
      }).then(function (result) { if (result) return result; return state; })
        .catch(function (error) { if (!destroyed) setError(errorMessage(error, '上传文件失败')); return state; })
        .then(function (result) { setBusy(false); return result || state; });
    }
    function bindEvents() {
      Array.prototype.forEach.call(host.querySelectorAll('[data-browser-command]'), function (button) {
        button.addEventListener('click', function () { runCommand(button.dataset.browserCommand); });
      });
      if (refs.address) refs.address.addEventListener('keydown', function (event) {
        if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
        event.preventDefault(); openAddress(refs.address.value);
      });
      if (refs.watch) refs.watch.addEventListener('click', function () { runCommand('watch'); });
      if (refs.takeover) refs.takeover.addEventListener('click', takeover);
      if (refs.returnButton) refs.returnButton.addEventListener('click', returnToBot);
      if (refs.fallback && typeof options.onFallback === 'function') refs.fallback.addEventListener('click', options.onFallback);
      var uploadButton = host.querySelector('[data-browser-upload]');
      if (uploadButton) uploadButton.addEventListener('click', upload);
      if (refs.remoteSend) refs.remoteSend.addEventListener('click', remoteSend);
      if (refs.remoteField) refs.remoteField.addEventListener('keydown', function (event) { if (event.key === 'Enter') { event.preventDefault(); remoteSend(); } });
      if (refs.preview) refs.preview.addEventListener('click', remoteClick);
      var accept = host.querySelector('[data-browser-dialog-accept]');
      var reject = host.querySelector('[data-browser-dialog-reject]');
      if (accept) accept.addEventListener('click', function () { commandWithResult(commandPayload('dialog', { accept:true })); });
      if (reject) reject.addEventListener('click', function () { commandWithResult(commandPayload('dialog', { accept:false })); });
      if (bridge && typeof bridge.onScreenUpdate === 'function') {
        var off = bridge.onScreenUpdate(function (update) {
          if (destroyed || !update) return;
          var item = update.screen || update;
          if (item.botId && String(item.botId) !== String(botId)) return;
          try { applyResult(item); } catch (_) {}
        });
        if (typeof off === 'function') unsubscribers.push(off);
      }
      if (bridge && typeof bridge.onBrowserUpdate === 'function') {
        var offBrowser = bridge.onBrowserUpdate(function (update) {
          if (!destroyed && update && (!update.botId || String(update.botId) === String(botId))) { try { applyResult(update); } catch (_) {} }
        });
        if (typeof offBrowser === 'function') unsubscribers.push(offBrowser);
      }
      if (typeof root.ResizeObserver === 'function' && refs.embed) {
        resizeObserver = new root.ResizeObserver(function () { if (isHuman() && embedWanted) scheduleEmbed(); });
        resizeObserver.observe(refs.embed);
      }
      onWindowResize = scheduleEmbed;
      root.addEventListener('resize', onWindowResize);
      onScroll = function () { if (isHuman() && embedWanted) scheduleEmbed(); };
      root.addEventListener('scroll', onScroll, true);
      if (typeof root.MutationObserver === 'function') {
        overlayObserver = new root.MutationObserver(function () { if (!destroyed && isHuman() && embedWanted) syncEmbed(); });
        var embedWatch = [root.document.body, root.document.getElementById('space-view'), '#modal-mask', '#set-mask', '#ctx-mask', '#agent-mask', '#task-mask', '#node-mask', '#org-drawer']
          .map(function (target) { return typeof target === 'string' ? root.document.querySelector(target) : target; })
          .filter(Boolean);
        embedWatch.forEach(function (target) {
          overlayObserver.observe(target, { attributes:true, attributeFilter:['class', 'hidden', 'aria-hidden', 'data-view'] });
        });
      }
      onVisibility = function () {
        if (destroyed) return;
        if (root.document.hidden) { if (isHuman() && state.embedded) embed(false); }
        else { render(); refresh(false); if (isHuman() && embedWanted) syncEmbed(); }
      };
      root.document.addEventListener('visibilitychange', onVisibility);
    }
    bindEvents(); render(); refresh(false);
    return {
      refresh:refresh,
      command:runCommand,
      takeover:takeover,
      returnToBot:returnToBot,
      state:function () { return state; },
      destroy:function () {
        if (destroyed) return;
        destroyed = true; ++epoch; clearTimeout(pollTimer); if (resizeFrame) { if (root.cancelAnimationFrame) root.cancelAnimationFrame(resizeFrame); else clearTimeout(resizeFrame); resizeFrame = 0; }
        if (resizeObserver) resizeObserver.disconnect();
        if (overlayObserver) overlayObserver.disconnect();
        unsubscribers.forEach(function (off) { try { off(); } catch (_) {} });
        if (onWindowResize) root.removeEventListener('resize', onWindowResize);
        if (onScroll) root.removeEventListener('scroll', onScroll, true);
        if (onVisibility) root.document.removeEventListener('visibilitychange', onVisibility);
        embedWanted = false;
        if (isHuman()) embed(false);
      }
    };
  }

  return {
    html:browserMarkup,
    mount:mount,
    escapeHtml:esc,
    normalizeTabs:normalizeTabs,
    normalizeFiles:normalizeFiles,
    normalizeState:normalizeState,
    targetOptionsForState:targetOptionsForState,
    clipBounds:clipBounds,
    normalizeAddress:normalizeAddress,
    commandPayload:commandPayload
  };
}));
