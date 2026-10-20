'use strict';

(function () {
  var cache = Object.create(null);
  var bindings = Object.create(null);
  var keys = ['Enter','Tab','Escape','Backspace','Ctrl+A','Ctrl+S','Ctrl+O','Ctrl+N','Ctrl+W','Ctrl+L','Ctrl+C','Ctrl+V','Ctrl+X','Ctrl+Z','Alt+Tab','Alt+F4','Delete','Home','End','PageUp','PageDown','Shift+Tab','F2','F5'];
  var apps = ['editor','files','browser'];
  var appLabels = {editor:'编辑器', files:'文件管理器', browser:'浏览器'};
  var esc = function (value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
  var bridge = function () { return window.OpenBotBridge || window.grokbot || null; };
  var stateFor = function (botId, fallback) {
    var id = String(botId || '');
    if (!cache[id]) cache[id] = { botId:id, hostId:'', screenDriverId:'linux-desktop', screenId:'', generation:0, inputRevision:0, running:false, owner:'agent', loading:false, busy:false, available:false, configured:false, blocked:false, desktopEnabled:false, cleanupRequired:false, permissionRevision:0, driver:null, files:[], shot:null, error:'', statusAt:0, captureAt:0, pollTimer:0, requestToken:0 };
    if (fallback && !cache[id].statusAt) {
      // The browser workbench shares this render path. Only carry the node
      // identity into the desktop cache; browser screen ids and generations
      // must never become desktop targets before the first status reply.
      if (fallback.hostId !== undefined) cache[id].hostId = fallback.hostId || '';
      cache[id].remote = fallback.remote === true || fallback.executionLocation === 'node';
    }
    return cache[id];
  };
  var target = function (st, includeInput) {
    var shot = st.shot || {}, out = {};
    ['hostId','screenDriverId','screenId','generation'].forEach(function (key) { var value = shot[key] !== undefined && shot[key] !== null && shot[key] !== '' ? shot[key] : st[key]; if (value !== undefined && value !== null && value !== '') out[key] = value; });
    if (includeInput) out.inputRevision = shot.inputRevision !== undefined ? shot.inputRevision : Number(st.inputRevision || 0);
    return out;
  };
  var hasFrame = function (st) { var shot = st.shot; return !!(shot && shot.dataUrl && ['hostId','screenDriverId','screenId','generation','inputRevision'].every(function (key) { return shot[key] !== undefined && shot[key] !== null && shot[key] !== '' && shot[key] === st[key]; })); };
  var statusValue = function (result) {
    if (!result || typeof result !== 'object') return result;
    return result.status && typeof result.status === 'object' ? Object.assign({}, result, result.status) : result;
  };
  var apply = function (st, result) {
    var value = statusValue(result) || {};
    if (value.botId && String(value.botId) !== String(st.botId) || value.screenDriverId && value.screenDriverId !== 'linux-desktop') return false;
    if (result && result.ok === false) { st.error = result.message || result.reason || '云桌面状态不可用'; return false; }
    var identityChanged = ['hostId','screenDriverId','screenId'].some(function (key) { return value[key] !== undefined && value[key] !== st[key]; });
    if (!identityChanged && (value.generation !== undefined && value.generation < st.generation ||
        (value.generation === undefined || value.generation === st.generation) && value.inputRevision !== undefined && value.inputRevision < st.inputRevision)) return false;
    if (identityChanged || value.generation !== undefined && value.generation !== st.generation ||
        value.inputRevision !== undefined && value.inputRevision !== st.inputRevision || value.running === false) st.shot = null;
    if (value.hostId !== undefined) st.hostId = value.hostId || '';
    if (value.screenDriverId !== undefined) st.screenDriverId = value.screenDriverId || 'linux-desktop';
    if (value.screenId !== undefined) st.screenId = value.screenId || '';
    ['generation','inputRevision','running','owner','desktopEnabled','cleanupRequired','permissionRevision','available','configured','blocked','reason','title'].forEach(function (key) { if (value[key] !== undefined) st[key] = value[key]; });
    if (value.driver) st.driver = value.driver;
    if (value.description) st.description = value.description;
    st.statusAt = Date.now();
    if (value.reason && value.available === false) st.error = value.reason;
    else if (!value.reason) st.error = '';
    return true;
  };
  var request = function (st, operation, extra) {
    var api = bridge();
    if (!api || typeof api.desktopRequest !== 'function') return Promise.reject(new Error('当前版本没有云桌面接口'));
    var needsInputRevision = operation === 'input' || operation === 'launch' || operation === 'control' || operation === 'close' || operation === 'files';
    var body = { botId: st.botId, operation: operation, screenDriverId:'linux-desktop' };
    if (operation !== 'status' && operation !== 'permission') Object.assign(body, target(st, needsInputRevision));
    if (operation === 'permission' && st.hostId) body.hostId = st.hostId;
    // The desktop driver is a separate target from the browser screen that
    // owns this card, even while the first status request is in flight.
    body.screenDriverId = 'linux-desktop';
    return api.desktopRequest(Object.assign(body, extra || {}));
  };
  var refresh = function (st, repaint) {
    if (st.busy) return Promise.resolve(st);
    st.busy = true;
    return Promise.resolve().then(function () { return request(st, 'status'); }).then(function (r) { apply(st, r); st.statusAt = Date.now(); return st; }).catch(function (e) { st.error = e.message || '云桌面状态读取失败'; st.statusAt = Date.now(); return st; }).then(function () { st.busy = false; if (repaint) repaint(); return st; });
  };
  var capture = function (st, repaint) {
    if (st.loading || st.busy || st.pendingClick || !st.running) return Promise.resolve(st);
    var token = ++st.requestToken, requested = target(st, true); st.loading = true;
    return Promise.resolve().then(function () {
      if (token !== st.requestToken) return null;
      return request(st, 'capture');
    }).then(function (r) {
      // Keep the frame the user actually clicked while distinguishing a
      // single click from a double click. A repaint would dispose its timer.
      if (token !== st.requestToken || st.pendingClick) return;
      if (!r || r.ok !== true) throw new Error((r && r.message) || '截图失败');
      var shot = r.shot && typeof r.shot === 'object' ? r.shot : r;
      var frame = Object.assign({}, shot);
      ['hostId','screenDriverId','screenId','generation','inputRevision'].forEach(function (key) {
        if (r[key] !== undefined) frame[key] = r[key];
      });
      var stale = ['hostId','screenDriverId','screenId','generation'].some(function (key) {
        return frame[key] === undefined || frame[key] !== requested[key] || frame[key] !== st[key];
      });
      if (stale || !st.running || !Number.isSafeInteger(frame.inputRevision) ||
          frame.inputRevision < st.inputRevision || frame.inputRevision < requested.inputRevision || !apply(st, frame)) return;
      st.shot = frame; st.captureAt = Date.now(); st.error = '';
    }).catch(function (e) { if (token === st.requestToken) st.error = e.message || '截图失败'; }).then(function () { if (token === st.requestToken) { st.loading = false; if (repaint && !st.pendingClick) repaint(); } return st; });
  };
  var html = function (opts) {
    opts = opts || {}; var b = opts.bot || {}, st = stateFor(b.id, opts.state), remote = b.executionLocation === 'node' || st.remote === true;
    if (!remote) return '';
    var d = st.driver || {}, hasStatus = st.statusAt > 0, blocked = st.blocked === true || d.blocked === true, available = hasStatus ? st.available === true : st.available === true || d.available === true, configured = st.configured === true || d.configured === true, ready = st.running === true && available && !blocked && st.cleanupRequired !== true;
    var status = st.cleanupRequired === true ? '待重试关闭' : ready ? (st.owner === 'human' ? '人工接管' : 'bot 控制') : available ? '已连接，未启动' : configured ? '待检查' : '节点未提供';
    var mark = ready ? 'ready' : (st.busy || st.loading ? 'loading' : st.error ? 'error' : 'idle');
    var frame = st.shot && st.shot.dataUrl ? '<img data-ob-desktop-img src="'+esc(st.shot.dataUrl)+'" alt="云端 Linux 桌面截图">' : '<div class="ob-desktop-placeholder"><strong>'+esc(available ? (ready ? '等待桌面截图' : '云桌面尚未启动') : '云端桌面不可用')+'</strong>'+esc(st.error || (available ? '点击“启动桌面”创建独立 Linux 会话。' : (d.reason || '当前节点尚未配置并通过桌面运行时探测。')) )+'</div>';
    var permission = (available || st.desktopEnabled === true) ? '<button class="btn '+(st.desktopEnabled === true ? '' : 'primary')+'" data-ob-desktop-permission data-enabled="'+(st.desktopEnabled === true ? 'false' : 'true')+'" '+(st.busy || (!available && st.desktopEnabled !== true) ? 'disabled' : '')+'>'+(st.desktopEnabled === true ? '关闭桌面权限' : '开启桌面权限')+'</button>' : '';
    var controls = available ? '<button class="btn primary" data-ob-desktop-open '+(st.running || st.busy || st.cleanupRequired ? 'disabled':'')+'>启动桌面</button><button class="btn" data-ob-desktop-refresh '+(st.busy ? 'disabled':'')+'>刷新状态</button>'+permission : '<button class="btn" data-ob-desktop-refresh '+(st.busy ? 'disabled':'')+'>重新检查</button>'+permission;
    var frameActionDisabled = st.busy || st.loading || !hasFrame(st);
    if (ready) controls += '<button class="btn" data-ob-desktop-control="'+(st.owner === 'human' ? 'release' : 'takeover')+'" '+(frameActionDisabled ? 'disabled' : '')+'>'+(st.owner === 'human' ? '交还 Bot' : '接管桌面')+'</button><button class="btn" data-ob-desktop-capture '+(st.busy || st.loading ? 'disabled' : '')+'>刷新预览</button><button class="btn danger" data-ob-desktop-close '+(st.busy ? 'disabled' : '')+'>关闭桌面</button>';
    else if (st.cleanupRequired === true) controls += '<button class="btn danger" data-ob-desktop-retry-close '+(st.busy ? 'disabled' : '')+'>重试关闭</button>';
    var disabled = !(ready && st.owner === 'human' && hasFrame(st) && !st.loading && !st.busy);
    var selectedKey = st.selectedKey && keys.indexOf(st.selectedKey) >= 0 ? st.selectedKey : keys[0];
    var draftText = st.draftText !== undefined ? st.draftText : '';
    var taskDraft = st.taskDraft !== undefined ? st.taskDraft : '';
    var keyOptions = keys.map(function (key) { return '<option value="'+esc(key)+'"'+(key === selectedKey ? ' selected' : '')+'>'+esc(key)+'</option>'; }).join('');
    var files = Array.isArray(st.files) && st.files.length ? st.files.map(function (file) { return '<div class="ob-desktop-file-row"><span class="ob-desktop-file-name" title="'+esc(file.name)+'">'+esc(file.name)+'</span><span class="ob-desktop-file-meta">'+esc(file.size)+' B</span><button type="button" data-ob-desktop-save="'+esc(file.name)+'" '+(disabled ? 'disabled' : '')+'>保存</button></div>'; }).join('') : '<div class="ob-desktop-note">工作目录暂无文件。</div>';
    return '<section class="ob-desktop-workbench" data-ob-desktop data-bot-id="'+esc(b.id)+'" aria-label="云端 Linux 桌面">'
      + '<div class="ob-desktop-head"><div><div class="ob-desktop-title">云端 Linux 桌面</div><div class="ob-desktop-subtitle">独立容器内的完整桌面 · 通过截图与受控输入操作</div></div><span class="ob-desktop-runtime"><i class="ob-desktop-runtime-mark" data-state="'+mark+'"></i>'+esc(status)+'</span></div>'
      + '<div class="ob-desktop-toolbar">'+controls+'<button class="btn" data-ob-desktop-launch="editor" '+(ready && !st.busy?'':'disabled')+'>编辑器</button><button class="btn" data-ob-desktop-launch="files" '+(ready && !st.busy?'':'disabled')+'>文件管理器</button><button class="btn" data-ob-desktop-launch="browser" '+(ready && !st.busy?'':'disabled')+'>浏览器</button></div>'
      + '<div class="ob-desktop-frame" data-busy="'+(st.loading?'true':'false')+'">'+frame+'</div>'
      + '<div class="ob-desktop-meta"><span class="'+(st.error || st.actionNotice?'error':'')+'">'+esc(st.error || st.actionNotice || (st.captureAt ? '画面来自当前会话 · 可点击画面发送坐标' : '观看不会自动接管桌面'))+'</span><span>'+esc(ready ? '1280 × 820' : '未启动')+'</span></div>'
      + '<div class="ob-desktop-controls"><div class="ob-desktop-key-row"><select data-ob-desktop-key aria-label="云桌面快捷键" '+(disabled?'disabled':'')+'>'+keyOptions+'</select><button class="btn" data-ob-desktop-send-key '+(disabled?'disabled':'')+'>发送按键</button></div></div>'
      + '<div class="ob-desktop-input-row"><textarea data-ob-desktop-text placeholder="接管后输入 UTF-8 文本到当前应用" '+(disabled?'disabled':'')+'>'+esc(draftText)+'</textarea><button class="btn" data-ob-desktop-send-text '+(disabled?'disabled':'')+'>粘贴文本</button></div>'
      + '<div class="ob-desktop-files"><div class="ob-desktop-files-head"><span class="ob-desktop-files-title">云端工作目录</span><span><button class="btn" data-ob-desktop-files '+(ready && !st.busy?'':'disabled')+'>刷新文件</button><button class="btn" data-ob-desktop-import '+(disabled?'disabled':'')+'>导入文件</button></span></div><div class="ob-desktop-file-list">'+files+'</div></div>'
      + '<div class="ob-desktop-task"><div class="ob-desktop-task-row"><input data-ob-desktop-task value="'+esc(taskDraft)+'" placeholder="交给云桌面 Bot 的任务，例如：打开编辑器保存一份说明" '+(st.desktopEnabled === true && !st.cleanupRequired && !st.busy?'':'disabled')+'><button class="btn" data-ob-desktop-dispatch '+(st.desktopEnabled === true && !st.cleanupRequired && !st.busy?'':'disabled')+'>派发桌面任务</button></div><div class="ob-desktop-task-status" data-ob-desktop-task-status>任务状态由现有审批与任务面板返回。</div></div>'
      + '<div class="ob-desktop-note">桌面权限独立于浏览器权限；查看不会接管，输入前需要明确接管。每次操作都绑定当前截图版本。</div></section>';
  };
  var bind = function (root, bot, options) {
    options = options || {}; var card = root && root.querySelector('[data-ob-desktop][data-bot-id="'+String(bot.id).replace(/"/g,'')+'"]'); if (!card) return;
    if (card.__obDesktopBinding && typeof card.__obDesktopBinding.dispose === 'function') card.__obDesktopBinding.dispose();
    var listeners = [], listen = function (targetNode, eventName, handler) {
      if (!targetNode || typeof targetNode.addEventListener !== 'function') return;
      targetNode.addEventListener(eventName, handler);
      listeners.push(function () { targetNode.removeEventListener(eventName, handler); });
    };
    var st = stateFor(bot.id, options.state), repaint = options.rerender || function () {}, timer = card.__obTimer;
    var selectedKey = st.selectedKey && keys.indexOf(st.selectedKey) >= 0 ? st.selectedKey : keys[0];
    var draftText = st.draftText !== undefined ? st.draftText : '';
    var taskDraft = st.taskDraft !== undefined ? st.taskDraft : '';
    if (timer) clearTimeout(timer);
    var rerender = function () {
      if (document.body.contains(card)) { repaint(); return; }
      // An action receipt can replace the card before its follow-up capture
      // returns. Paint the current binding instead of waiting for another poll.
      var current = bindings[String(bot.id)];
      if (current && current.repaint !== rerender) current.repaint();
    };
    var run = function (fn, mutation, input) {
      if (st.busy) return Promise.resolve({ ok:false, pending:true });
      st.busy = true;
      if (mutation) { ++st.requestToken; st.loading = false; }
      return Promise.resolve().then(fn).catch(function (e) {
        return { ok:false, message:e.message || '云桌面操作失败', code:e.code,
          actionApplied:input === true || e.actionApplied === true,
          requiresObservation:input === true || e.requiresObservation === true };
      }).then(function (r) {
        if (!r || r.ok !== true) {
          r = r || { ok:false, message:'云桌面操作失败' };
          if (!r.canceled) st.error = r.message || '云桌面操作失败';
          if (r.actionApplied || r.requiresObservation) {
            st.shot = null; st.captureAt = 0;
            st.actionNotice = (r.message || '操作回执未确认') + '；操作可能已执行，请核对画面后再继续。';
          }
          return r;
        }
        if (!apply(st, r)) return { ok:false, message:'桌面已变化，请刷新后重试' };
        if (input || st.running === false) st.actionNotice = '';
        return r;
      }).finally(function () { st.busy = false; rerender(); });
    };
    var schedule = function () { if (!document.hidden && document.body.contains(card)) card.__obTimer = setTimeout(function () { if (document.hidden) { card.__obTimer=0; return; } if (st.running && !st.busy) capture(st, rerender); schedule(); }, 2000); };
    // A status request may already be in flight when the host rerenders the
    // same Bot card. Do not turn that pending request into a synchronous
    // rebind loop; the owner of the in-flight request will repaint once.
    var needsInitialStatus = !st.busy && (!st.statusAt || (Date.now() - st.statusAt > 1500));
    var initial = (needsInitialStatus ? refresh(st, null) : Promise.resolve(st)).then(function () { if (needsInitialStatus && st.running) return capture(st, rerender); if (needsInitialStatus) rerender(); }).finally(schedule); if (initial && typeof initial.catch === 'function') initial.catch(function () {});
    var q = function (operation, extra) { return run(function () { return request(st, operation, extra); }, operation !== 'files', operation === 'input' || operation === 'launch'); };
    var observeAfter = function (r) { if (r && (r.ok === true || r.actionApplied || r.requiresObservation)) return capture(st, rerender); };
    listen(card.querySelector('[data-ob-desktop-open]'), 'click', function () { q('open').then(observeAfter); });
    listen(card.querySelector('[data-ob-desktop-refresh]'), 'click', function () { refresh(st, rerender); });
    listen(card.querySelector('[data-ob-desktop-capture]'), 'click', function () { capture(st, rerender); });
    var preserveCloseError = function (message) {
      var error = message || st.error || '桌面关闭未确认，请重试关闭';
      return refresh(st, function () { st.error = error; repaint(); });
    };
    var closeDesktop = function () {
      q('close').then(function (r) {
        if (r.ok === true) { st.running=false; st.shot=null; st.cleanupRequired = r.cleanupRequired === true; st.captureAt=0; rerender(); }
        else preserveCloseError(r.message || st.error);
      });
    };
    listen(card.querySelector('[data-ob-desktop-close]'), 'click', closeDesktop);
    listen(card.querySelector('[data-ob-desktop-retry-close]'), 'click', closeDesktop);
    listen(card.querySelector('[data-ob-desktop-control]'), 'click', function (event) { var command=event.currentTarget.dataset.obDesktopControl; q('control', { command:command }).then(function (r) { if (r.ok === true && command === 'takeover') capture(st, rerender); }); });
    listen(card.querySelector('[data-ob-desktop-permission]'), 'click', function (event) { if (st.busy) return; var enabled = event.currentTarget.dataset.enabled === 'true'; var prompt = enabled ? '开启云端桌面权限后，这个 Bot 可以在独立 Linux 容器内操作完整桌面。是否继续？' : '关闭云端桌面权限后，桌面输入、应用启动和桌面任务会停止。是否继续？'; if (!window.confirm(prompt)) return; q('permission',{enabled:enabled,permissionRevision:Number(st.permissionRevision||0)}).then(function(r){ if (r.ok === true && !enabled) { st.running=false; st.owner='agent'; st.shot=null; st.captureAt=0; } rerender(); }); });
    Array.prototype.forEach.call(card.querySelectorAll('[data-ob-desktop-launch]'), function (button) { listen(button, 'click', function () { if (st.busy) return; if (!hasFrame(st)) { st.error='请先刷新当前桌面截图'; rerender(); return; } q('launch',{app:button.dataset.obDesktopLaunch}).then(observeAfter); }); });
    var img=card.querySelector('[data-ob-desktop-img]'); if (img) {
      var clickTimer=0;
      var clickAt=function(event, button, clickCount){ if (st.busy || st.owner !== 'human' || !hasFrame(st)) return; var box=img.getBoundingClientRect(), shot=st.shot||{}; if(!box.width||!box.height)return; q('input',{action:{type:'click',button:button||'left',clickCount:clickCount||1,x:Math.round((event.clientX-box.left)*(Number(shot.width||1280)/box.width)),y:Math.round((event.clientY-box.top)*(Number(shot.height||820)/box.height))}}).then(observeAfter); };
      var clickLeft=function(event){
        if (st.busy || st.owner !== 'human' || !hasFrame(st)) return;
        var snapshot={clientX:event.clientX,clientY:event.clientY};
        clearTimeout(clickTimer);
        if (event.detail >= 2) { clickTimer=0; st.pendingClick=false; clickAt(snapshot,'left',2); return; }
        st.pendingClick=true;
        clickTimer=setTimeout(function(){clickTimer=0;st.pendingClick=false;clickAt(snapshot,'left',1);},500);
      };
      listen(img, 'click', clickLeft);
      listen(img, 'contextmenu', function(e){e.preventDefault();clearTimeout(clickTimer);clickTimer=0;st.pendingClick=false;clickAt(e,'right',1);});
      listeners.push(function(){clearTimeout(clickTimer);st.pendingClick=false;});
    }
    var keyInput = card.querySelector('[data-ob-desktop-key]');
    if (keyInput) { keyInput.value = selectedKey; listen(keyInput, 'change', function () { st.selectedKey = keyInput.value; }); }
    var textInput = card.querySelector('[data-ob-desktop-text]');
    if (textInput) { textInput.value = draftText; listen(textInput, 'input', function () { st.draftText = textInput.value; }); }
    var taskInput = card.querySelector('[data-ob-desktop-task]');
    if (taskInput) { taskInput.value = taskDraft; listen(taskInput, 'input', function () { st.taskDraft = taskInput.value; }); }
    listen(card.querySelector('[data-ob-desktop-send-key]'), 'click', function(){if(st.busy||!hasFrame(st))return;var select=card.querySelector('[data-ob-desktop-key]'); if(select) { st.selectedKey = select.value; q('input',{action:{type:'key',key:select.value}}).then(observeAfter); }});
    listen(card.querySelector('[data-ob-desktop-send-text]'), 'click', function(){if(st.busy||!hasFrame(st))return;var text=card.querySelector('[data-ob-desktop-text]'); if(!text||!text.value)return; var sentText=text.value; st.draftText = sentText; q('input',{action:{type:'type',text:sentText}}).then(function(r){if(r.ok===true&&st.draftText===sentText){if(text.value===sentText)text.value='';st.draftText='';}return observeAfter(r);});});
    listen(card.querySelector('[data-ob-desktop-files]'), 'click', function(){q('files').then(function(r){if(r.ok===true){if(Array.isArray(r.files))st.files=r.files;else if(Array.isArray(r.data))st.files=r.data;rerender();}});});
    Array.prototype.forEach.call(card.querySelectorAll('[data-ob-desktop-save]'),function(button){listen(button, 'click', function(){var api=bridge(); if(api&&api.desktopSaveFile)run(function(){return api.desktopSaveFile({botId:bot.id,name:button.dataset.obDesktopSave,hostId:st.hostId,screenDriverId:'linux-desktop',screenId:st.screenId,generation:st.generation,inputRevision:st.inputRevision});},false);});});
    listen(card.querySelector('[data-ob-desktop-import]'), 'click', function(){var api=bridge();if(api&&api.desktopSelectFile)run(function(){return api.desktopSelectFile(Object.assign({botId:bot.id},target(st,true)));},true,true).then(observeAfter);});
    listen(card.querySelector('[data-ob-desktop-dispatch]'), 'click', function(){if(st.busy)return;var input=card.querySelector('[data-ob-desktop-task]'),out=card.querySelector('[data-ob-desktop-task-status]');if(!input||!input.value.trim())return;var api=bridge();if(!api||!api.dispatchTask)return;var instruction=input.value.trim();out.textContent='正在提交桌面任务…';run(function(){return api.dispatchTask({botId:bot.id,title:'云端桌面任务',instruction:instruction,mode:'desktop'});},true).then(function(r){out.textContent=r&&r.message?r.message:(r&&r.ok===true&&r.task?'任务已提交，状态见任务面板':'未确认任务提交结果');});});
    var bindId = String(bot.id), previous = bindings[bindId];
    if (previous && typeof previous.dispose === 'function') previous.dispose();
    var onVisibility = function(){
      if (!document.body.contains(card)) { dispose(); return; }
      if (document.hidden) { clearTimeout(card.__obTimer); card.__obTimer=0; return; }
      refresh(st,rerender).then(function(){if(st.running)capture(st,rerender);}).finally(schedule);
    };
    var disposed = false;
    var observer = typeof MutationObserver === 'function' ? new MutationObserver(function(){ if (!document.body.contains(card)) dispose(); }) : null;
    var dispose = function(){
      if (disposed) return;
      disposed = true;
      clearTimeout(card.__obTimer);
      card.__obTimer = 0;
      listeners.splice(0).forEach(function (remove) { remove(); });
      if (observer) observer.disconnect();
      if (card.__obDesktopBinding && card.__obDesktopBinding.dispose === dispose) delete card.__obDesktopBinding;
      if (bindings[bindId] && bindings[bindId].dispose === dispose) delete bindings[bindId];
    };
    bindings[bindId] = { dispose:dispose, repaint:rerender };
    listen(document, 'visibilitychange', onVisibility);
    if (observer && document.body) observer.observe(document.body, { childList:true, subtree:true });
    card.__obDesktopBinding = { dispose:dispose };
  };
  window.OpenBotDesktop = { html:html, bind:bind, stateFor:stateFor, capture:capture };
})();
