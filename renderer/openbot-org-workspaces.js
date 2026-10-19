(function(root){
  'use strict';

  /*
   * This module deliberately owns a small, separate UI island.  It never
   * reads the ordinary Bot message or memory arrays.  The host supplies the
   * organization-scoped bridge; a missing method is surfaced as unavailable
   * instead of being replaced with a demo conversation.
   */
  var bridge = null;
  var onOpenBot = null;
  var initialized = false;
  var open = false;
  var lifeEpoch = 0;
  var viewEpoch = 0;
  var stateEpoch = 0;
  var composing = false;
  var refreshQueued = false;
  var focusBefore = null;
  var model = { revision:0, bots:[], spaces:[] };
  var pane = null;
  var current = { spaceId:'', botId:'', mode:'group' };
  var showCreate = false;
  var stateBusy = false;
  var createDraft = { name:'', leaderBotId:'', memberBotIds:[] };
  var drafts = Object.create(null);
  var draftSelection = Object.create(null);
  var sendBusy = Object.create(null);
  var activeRuns = Object.create(null);
  var memoryUi = { open:false, editor:null, access:null };
  var view = 'chat';
  var chartController = null;
  var dashboardController = null;
  var dashboardSnapshot = null;
  var dashboardQuery = null;
  var dashboardEpoch = 0;
  var dom = Object.create(null);
  var unsubscribe = null;
  // The scoped conversation surface can temporarily leave the modal and live
  // inside the main chat column.  Keep one DOM owner so drafts, run epochs and
  // the existing scoped bridge calls are shared by both presentations.
  var inlineMounted = false;
  var inlineHost = null;
  var inlineRoot = null;
  var inlineSpaceSelect = null;
  var inlineSelectionRequired = false;
  var inlineResume = null;
  var onStateChange = null;
  var onSelectionChange = null;

  function el(tag, className, text){
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function attr(node, name, value){
    if (value === undefined || value === null) node.removeAttribute(name);
    else node.setAttribute(name, String(value));
    return node;
  }
  function button(id, className, text){
    var node = el('button', className, text);
    node.type = 'button';
    if (id) node.id = id;
    return node;
  }
  function safeText(value, fallback){
    var text = value === undefined || value === null ? '' : String(value);
    return text || (fallback || '');
  }
  function safeColor(value){
    return /^#[0-9a-f]{6}$/i.test(String(value || '')) ? String(value) : '#5b8cff';
  }
  function idFor(value){
    return value === undefined || value === null ? '' : String(value);
  }
  function uuid(){
    if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID();
    return 'org-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function apiCall(name, args){
    if (!bridge || typeof bridge[name] !== 'function') return Promise.reject(new Error('工作空间服务尚未连接，请使用桌面版或重新连接节点。'));
    var result;
    try { result = args === undefined ? bridge[name]() : bridge[name](args); }
    catch (error) { return Promise.reject(error); }
    return Promise.resolve(result).then(function(value){
      if (value && value.ok === false) throw new Error(value.message || '工作空间请求失败');
      return value;
    });
  }
  function setStatus(text, tone){
    [dom.status,dom.inlineStatus].forEach(function(target){
      if (!target) return;
      target.textContent = text ? String(text) : '';
      if (tone) target.dataset.tone = tone;
      else target.removeAttribute('data-tone');
    });
  }
  function botById(id){
    var key = idFor(id);
    for (var i=0;i<model.bots.length;i++) if (model.bots[i].id === key) return model.bots[i];
    return null;
  }
  function spaceById(id){
    var key = idFor(id);
    for (var i=0;i<model.spaces.length;i++) if (model.spaces[i].id === key) return model.spaces[i];
    return null;
  }
  function normalizeState(value){
    value = value && typeof value === 'object' ? value : {};
    var next = { revision:Number.isSafeInteger(value.revision) ? value.revision : 0,
      organizationRevision:Number.isSafeInteger(value.organizationRevision) ? value.organizationRevision : 0,
      primaryBotId:idFor(value.primaryBotId), bots:[], spaces:[], organization:null };
    (Array.isArray(value.bots) ? value.bots : []).forEach(function(raw){
      if (!raw || typeof raw !== 'object' || !raw.id) return;
      var item = {
        id:idFor(raw.id), name:safeText(raw.name, raw.id), avatar:safeText(raw.avatar, 'orbit'),
        color:safeColor(raw.color), model:safeText(raw.model), harness:safeText(raw.harness)
      };
      if (raw.unsupportedReason) item.unsupportedReason = safeText(raw.unsupportedReason);
      // Keep the optional field absent for legacy Bot records. The renderer
      // may normalize tags for display, but must not make an old object look
      // persisted with an empty tags array.
      if (Object.prototype.hasOwnProperty.call(raw,'tags')){
        if (root.OpenBotScope && typeof root.OpenBotScope.normalizeTags === 'function') item.tags = root.OpenBotScope.normalizeTags(raw.tags);
        else item.tags = Array.isArray(raw.tags) ? raw.tags.slice() : [];
      }
      if (next.bots.some(function(bot){ return bot.id === item.id; })) return;
      next.bots.push(item);
    });
    (Array.isArray(value.spaces) ? value.spaces : []).forEach(function(raw){
      if (!raw || typeof raw !== 'object' || !raw.id || !raw.name) return;
      var members = Array.isArray(raw.memberBotIds) ? raw.memberBotIds.map(idFor).filter(function(id){ return !!botByIdFrom(next.bots,id); }) : [];
      var leader = idFor(raw.leaderBotId);
      if (!members.length || members.indexOf(leader) < 0) return;
      next.spaces.push({
        id:idFor(raw.id), name:safeText(raw.name, '未命名空间'), leaderBotId:leader,
        memberBotIds:members, groupConversationId:idFor(raw.groupConversationId), tags:Array.isArray(raw.tags) ? raw.tags.slice() : []
      });
    });
    var suppliedOrganization = value.organization && typeof value.organization === 'object' ? value.organization : null;
    next.organization = {
      primaryBotId:next.primaryBotId,
      botIds:next.bots.map(function(bot){ return bot.id; }),
      spaces:next.spaces
    };
    if (suppliedOrganization && Array.isArray(suppliedOrganization.spaces)) next.organization.spaces = next.spaces;
    return next;
  }
  function botByIdFrom(list, id){
    for (var i=0;i<list.length;i++) if (list[i].id === id) return list[i];
    return null;
  }
  function normalizeView(value){
    value = value && typeof value === 'object' ? value : {};
    return {
      spaceId:idFor(value.spaceId), botId:idFor(value.botId), mode:value.mode === 'private' ? 'private' : 'group',
      conversationId:idFor(value.conversationId),
      messages:Array.isArray(value.messages) ? value.messages.filter(function(item){ return item && typeof item === 'object'; }).map(function(item){
        return { id:idFor(item.id), role:item.role === 'user' ? 'user' : 'assistant', speakerBotId:item.speakerBotId ? idFor(item.speakerBotId) : null,
          text:safeText(item.text), at:item.at, readerBotIds:Array.isArray(item.readerBotIds) ? item.readerBotIds.map(idFor) : [], runId:item.runId ? idFor(item.runId) : '' };
      }) : [],
      runs:Array.isArray(value.runs) ? value.runs.filter(function(item){ return item && typeof item === 'object'; }).map(function(item){
        return { id:idFor(item.id || item.runId), runId:idFor(item.runId || item.id), requestId:idFor(item.requestId), spaceId:idFor(item.spaceId), botId:idFor(item.botId), mode:item.mode === 'private' ? 'private' : 'group', conversationId:idFor(item.conversationId), status:safeText(item.status), error:safeText(item.error), startedAt:item.startedAt, endedAt:item.endedAt, usage:item.usage || null };
      }) : [],
      memories:Array.isArray(value.memories) ? value.memories.filter(function(item){ return item && typeof item === 'object'; }) : []
    };
  }
  function currentSpace(){ return spaceById(current.spaceId); }
  function currentBot(){ return botById(current.botId); }
  function conversationKey(){
    return [current.spaceId,current.botId,current.mode].join('|');
  }
  function rememberComposer(){
    if (!dom.composer) return null;
    // The selected pane may already have changed while the old textarea is
    // still mounted. Keep that draft with the pane that created it.
    var key = dom.composerKey || conversationKey();
    drafts[key] = dom.composer.value;
    draftSelection[key] = {
      start:typeof dom.composer.selectionStart === 'number' ? dom.composer.selectionStart : drafts[key].length,
      end:typeof dom.composer.selectionEnd === 'number' ? dom.composer.selectionEnd : drafts[key].length,
      focused:document.activeElement === dom.composer
    };
    return { key:key, value:drafts[key], selection:draftSelection[key] };
  }
  function avatarFor(bot, size){
    var host = el('span','org-workspaces-avatar');
    host.dataset.avatarSize = size || 'list';
    host.setAttribute('aria-hidden','true');
    if (bot && root.OpenBotAvatars && typeof root.OpenBotAvatars.markup === 'function'){
      // Avatar markup is produced by the existing local avatar renderer. The
      // renderer normalizes IDs and tones before returning its trusted SVG.
      host.innerHTML = root.OpenBotAvatars.markup(bot.avatar, safeColor(bot.color), {size:size || 'list'});
    } else {
      host.textContent = bot ? safeText(bot.name, '?').slice(0,1) : '?';
      host.style.background = bot ? safeColor(bot.color) : '#5b8cff';
    }
    return host;
  }
  function leaderName(space){
    var bot = space && botById(space.leaderBotId);
    return bot ? bot.name : '未指定负责人';
  }
  function statusLabel(status){
    return ({running:'执行中',done:'已完成',cancelled:'已取消',failed:'失败',interrupted:'已中断'})[status] || '处理中';
  }
  function formatTime(value){
    if (value === undefined || value === null || value === '') return '';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '';
    try { return date.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}); }
    catch (_) { return ''; }
  }
  function memoryKindLabel(kind){
    return ({bot:'Bot 私有', 'bot-space':'Bot × 空间', space:'空间共享', shared:'指定 Bot 共享'})[kind] || '记忆';
  }
  function memoryRecords(){
    return pane && Array.isArray(pane.memories) ? pane.memories.filter(function(item){ return item && item.deleted !== true; }) : [];
  }
  function activeRun(){
    var key = conversationKey(), runId = activeRuns[key];
    var runs = pane && Array.isArray(pane.runs) ? pane.runs : [];
    if (runId){
      for (var i=0;i<runs.length;i++) if (runs[i].runId === runId && runs[i].status === 'running') return runs[i];
    }
    for (var j=runs.length-1;j>=0;j--) if (runs[j].status === 'running'){
      if (!runs[j].conversationId || runs[j].conversationId === (pane && pane.conversationId)){ activeRuns[key] = runs[j].runId; return runs[j]; }
    }
    if (runId) delete activeRuns[key];
    return null;
  }
  function activeUnsupported(){
    var bot = currentBot();
    return bot && bot.unsupportedReason ? bot.unsupportedReason : '';
  }
  function syncViewSwitch(){
    if (!dom.viewSwitch) return;
    var buttons = dom.viewSwitch.querySelectorAll('[role="tab"]');
    Array.prototype.forEach.call(buttons, function(button){
      var active = button.dataset.view === view;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    });
  }
  function destroyChart(){
    if (chartController && typeof chartController.destroy === 'function') chartController.destroy();
    chartController = null;
  }
  function destroyDashboard(){
    if (dashboardController && typeof dashboardController.destroy === 'function') dashboardController.destroy();
    dashboardController = null;
  }
  function openSpaceFromChart(target){
    var space = target && spaceById(target.spaceId);
    if (!space) return;
    view = 'chat';
    syncViewSwitch();
    rememberComposer();
    var botId = target.botId && space.memberBotIds.indexOf(idFor(target.botId)) >= 0 ? idFor(target.botId) : space.leaderBotId;
    current = { spaceId:space.id, botId:botId, mode:target.mode === 'private' ? 'private' : 'group' };
    pane = null;
    viewEpoch++;
    renderSpaces();
    renderConversation(true);
    loadCurrentView(lifeEpoch);
  }
  function openBotFromChart(botId){
    var callback = onOpenBot;
    closeDialog();
    if (typeof callback === 'function') setTimeout(function(){ callback(idFor(botId)); }, 0);
  }
  function openDashboardFromChart(target){
    var botId = target && target.botId ? idFor(target.botId) : '';
    dashboardQuery = {};
    if (target && target.view) dashboardQuery.view = target.view;
    if (botId) dashboardQuery.botId = botId;
    view = 'dashboard';
    showCreate = false;
    viewEpoch++;
    stateEpoch++;
    syncViewSwitch();
    renderMain();
    loadDashboardSnapshot(lifeEpoch);
  }
  function openBotFromDashboard(botId){
    var callback = onOpenBot;
    closeDialog();
    if (typeof callback === 'function') setTimeout(function(){ callback(idFor(botId)); }, 0);
  }
  function selectDashboardBot(botId){
    var id = idFor(botId);
    if (!id || view !== 'dashboard') return;
    dashboardQuery = { botId:id };
    loadDashboardSnapshot(lifeEpoch);
  }
  function openSpaceFromDashboard(target){
    var spaceId = target && idFor(target.spaceId);
    if (!spaceId) return;
    // Dashboard rows are backed by the new snapshot and deliberately do not
    // hydrate the ordinary organization model. Switching to a conversation
    // is an explicit user action, so it is the point where the existing
    // orgWorkspaceState/orgWorkspaceView flow is allowed to resume.
    rememberComposer();
    view = 'chat';
    dashboardQuery = null;
    dashboardSnapshot = null;
    dashboardEpoch++;
    showCreate = false;
    pane = null;
    current = { spaceId:spaceId, botId:idFor(target.botId), mode:target.mode === 'private' ? 'private' : 'group' };
    viewEpoch++;
    syncViewSwitch();
    renderMain();
    loadState();
  }
  function renderChartView(){
    destroyChart();
    destroyDashboard();
    var host = el('div','org-chart-host');
    host.id = 'org-chart-host';
    dom.main.appendChild(host);
    if (model.error){
      var unavailable=el('section','org-chart-service-unavailable');unavailable.id='org-chart-unavailable';unavailable.setAttribute('role','alert');
      unavailable.appendChild(el('strong','', '组织图暂不可用'));
      unavailable.appendChild(el('span','', model.error));
      var retry=button('org-chart-retry','', '重试');retry.addEventListener('click',function(){loadState();});unavailable.appendChild(retry);host.appendChild(unavailable);return;
    }
    if (!root.OpenBotOrgChart || typeof root.OpenBotOrgChart.mount !== 'function'){
      host.appendChild(el('p','org-workspaces-error','组织图模块未加载，请重新打开工作空间。'));
      return;
    }
    chartController = root.OpenBotOrgChart.mount(host, {
      snapshot:model,
      onOpenSpace:openSpaceFromChart,
      onOpenBot:openBotFromChart,
      onOpenDashboard:openDashboardFromChart,
      onRetry:function(){ loadState(); }
    });
  }
  function renderDashboardView(){
    destroyChart();
    destroyDashboard();
    var host = el('div','org-bot-dashboard-host');
    host.id = 'org-bot-dashboard-host';
    dom.main.appendChild(host);
    if (!root.OpenBotBotDashboard || typeof root.OpenBotBotDashboard.mount !== 'function') {
      host.appendChild(el('p','org-workspaces-error','Bot 数据模块未加载，请重新打开工作空间。'));
      return;
    }
    dashboardController = root.OpenBotBotDashboard.mount(host, {
      snapshot:dashboardSnapshot || { loading:true },
      query:dashboardQuery || {},
      onOpenSpace:openSpaceFromDashboard,
      onOpenBot:openBotFromDashboard,
      onSelectBot:selectDashboardBot,
      onRefresh:function(){ loadDashboardSnapshot(lifeEpoch); }
    });
  }
  function setView(next){
    var nextView = next === 'chart' ? 'chart' : next === 'dashboard' ? 'dashboard' : 'chat';
    if (view === nextView){
      if (nextView === 'chart' && showCreate){ showCreate=false; renderMain(); }
      if (nextView === 'dashboard' && !dashboardQuery) dashboardQuery = current.botId ? { botId:current.botId } : {};
      syncViewSwitch();
      return;
    }
    rememberComposer();
    viewEpoch++;
    // The chart is an explicit browsing view. Leaving a create form must not
    // submit or mutate it; the existing createDraft remains intact so the
    // user can return to the form from the New button.
    if (nextView === 'chart' || nextView === 'dashboard') showCreate = false;
    if (nextView === 'dashboard' && !dashboardQuery) dashboardQuery = current.botId ? { botId:current.botId } : {};
    if (nextView === 'dashboard') stateEpoch++;
    view = nextView;
    syncViewSwitch();
    renderMain();
    if (view === 'dashboard') loadDashboardSnapshot(lifeEpoch);
    else loadState();
  }
  function createModal(){
    if (dom.overlay) return;
    var overlay = el('div'); overlay.id='org-workspaces-dialog'; overlay.hidden=true; overlay.setAttribute('aria-hidden','true');
    var win = el('section','org-workspaces-window'); win.setAttribute('role','dialog'); win.setAttribute('aria-modal','true'); win.setAttribute('aria-labelledby','org-workspaces-title'); win.setAttribute('aria-describedby','org-workspaces-subtitle');
    var header = el('header','org-workspaces-header');
    var heading = el('div','org-workspaces-heading');
    var title = el('h2','org-workspaces-title','工作空间'); title.id='org-workspaces-title';
    var subtitle = el('p','org-workspaces-subtitle','按空间组织 Bot 与群聊，记忆和会话由当前范围隔离。'); subtitle.id='org-workspaces-subtitle';
    heading.append(title,subtitle);
    var viewSwitch = el('div','org-workspaces-view-switch'); viewSwitch.setAttribute('role','tablist'); viewSwitch.setAttribute('aria-label','工作空间视图');
    var chatView = button('org-workspaces-view-chat','', '对话'); chatView.dataset.view='chat'; chatView.setAttribute('role','tab'); chatView.setAttribute('aria-selected','true'); chatView.addEventListener('click',function(){setView('chat');});
    var chartView = button('org-workspaces-view-chart','', '组织图'); chartView.dataset.view='chart'; chartView.setAttribute('role','tab'); chartView.setAttribute('aria-selected','false'); chartView.addEventListener('click',function(){setView('chart');});
    var dashboardView = button('org-workspaces-view-dashboard','', '数据面板'); dashboardView.dataset.view='dashboard'; dashboardView.setAttribute('role','tab'); dashboardView.setAttribute('aria-selected','false'); dashboardView.addEventListener('click',function(){setView('dashboard');});
    viewSwitch.append(chatView,chartView,dashboardView);
    var close = button('org-workspaces-close','org-workspaces-close','×'); close.setAttribute('aria-label','关闭工作空间'); close.title='关闭';
    header.append(heading,viewSwitch,close);
    var status = el('p','org-workspaces-status'); status.id='org-workspaces-status'; status.setAttribute('role','status'); status.setAttribute('aria-live','polite');
    var layout = el('div','org-workspaces-layout');
    var aside = el('aside','org-workspaces-spaces'); aside.setAttribute('aria-label','空间列表');
    var spacesHead = el('div','org-workspaces-spaces-head');
    var spacesTitle = el('span','org-workspaces-spaces-title','空间');
    var newButton = button('org-workspaces-new','org-workspaces-new','新建');
    spacesHead.append(spacesTitle,newButton);
    var spaceList = el('div','org-workspaces-space-list'); spaceList.id='org-workspaces-space-list';
    aside.append(spacesHead,spaceList);
    var main = el('main','org-workspaces-main'); main.id='org-workspaces-main';
    layout.append(aside,main);
    win.append(header,status,layout); overlay.appendChild(win); document.body.appendChild(overlay);
    dom.overlay=overlay;dom.window=win;dom.status=status;dom.spaceList=spaceList;dom.main=main;dom.layout=layout;dom.close=close;dom.newButton=newButton;dom.viewSwitch=viewSwitch;
    syncViewSwitch();
    close.addEventListener('click',closeDialog);
    newButton.addEventListener('click',function(){ showCreate=true; renderMain(); focusCreateName(); });
    overlay.addEventListener('click',function(event){ if (event.target === overlay) closeDialog(); });
  }
  function renderSpaces(){
    if (dom.spaceList){
      dom.spaceList.replaceChildren();
      if (!model.spaces.length) dom.spaceList.appendChild(el('p','org-workspaces-muted','还没有空间'));
      else model.spaces.forEach(function(space){
        var item = button('','org-workspaces-space-item'); item.dataset.spaceId=space.id; item.setAttribute('aria-current',String(space.id === current.spaceId));
        item.appendChild(avatarFor(botById(space.leaderBotId),'mini'));
        var copy=el('span','org-workspaces-space-copy'); copy.appendChild(el('span','org-workspaces-space-name',space.name)); copy.appendChild(el('span','org-workspaces-space-meta','负责人 · '+leaderName(space))); item.appendChild(copy);
        item.appendChild(el('span','org-workspaces-count',String(space.memberBotIds.length)));
        item.addEventListener('click',function(){ selectSpace(space.id); });
        dom.spaceList.appendChild(item);
      });
    }
    renderInlineSpaceSelect();
  }
  function ensureCurrent(){
    if (!model.spaces.length){ current.spaceId=''; current.botId=''; return; }
    var space=currentSpace();
    if (!space){
      if (inlineMounted && inlineSelectionRequired){ current.spaceId=''; current.botId=''; return; }
      space=model.spaces[0]; current.spaceId=space.id; current.botId=space.leaderBotId; current.mode='group';
    }
    if (space.memberBotIds.indexOf(current.botId)<0) current.botId=space.leaderBotId;
    if (current.mode!=='private' && current.mode!=='group') current.mode='group';
  }
  function renderInlineSpaceSelect(){
    if (!inlineSpaceSelect) return;
    inlineSpaceSelect.replaceChildren();
    if (!model.spaces.length){
      var empty=el('option','','没有可用空间'); empty.value=''; inlineSpaceSelect.appendChild(empty);
      inlineSpaceSelect.value=''; inlineSpaceSelect.disabled=true;
    } else {
      model.spaces.forEach(function(space){
        var option=el('option','',space.name+' · '+space.memberBotIds.length+' 个 Bot'); option.value=space.id; inlineSpaceSelect.appendChild(option);
      });
      inlineSpaceSelect.disabled=false; inlineSpaceSelect.value=current.spaceId || '';
    }
    if (inlineRoot){
      var count=inlineRoot.querySelector('.org-workspaces-inline-count');
      if (count) count.textContent=currentSpace() ? currentSpace().memberBotIds.length+' 个 Bot' : '请选择一个空间';
    }
  }
  function renderInlineEmpty(){
    dom.main.replaceChildren();
    var panel=el('section','org-workspaces-inline-empty');
    panel.appendChild(el('h2','org-workspaces-empty-title',model.spaces.length?'选择一个空间':'还没有可用空间'));
    panel.appendChild(el('p','org-workspaces-empty-note',model.spaces.length?'空间模式只显示所选空间的实际成员。请选择上方空间后开始这个空间的对话。':'当前没有空间成员范围；请先在工作空间中创建空间。'));
    if (model.error) panel.appendChild(el('p','org-workspaces-error',model.error));
    dom.main.appendChild(panel);
  }
  function renderMain(){
    var active = document.activeElement;
    var createFocus = active && active.closest && active.closest('#org-workspaces-create-form') ? {
      id:active.id || '', member:active.dataset && active.dataset.createMember ? active.dataset.createMember : ''
    } : null;
    rememberComposer();
    destroyChart();
    destroyDashboard();
    if (dom.layout) dom.layout.classList.toggle('is-dashboard', view === 'dashboard');
    dom.main.replaceChildren();
    if (view === 'dashboard' && !showCreate){
      renderDashboardView();
      return;
    }
    if (view === 'chart' && !showCreate){
      renderChartView();
      return;
    }
    if (inlineMounted){
      if (view === 'chart'){ renderChartView(); return; }
      if (!currentSpace()){ renderInlineEmpty(); return; }
      renderConversation(false);
      return;
    }
    if (showCreate || !model.spaces.length){
      renderCreatePanel();
      if (createFocus) setTimeout(function(){
        var target=createFocus.id ? document.getElementById(createFocus.id) : null;
        if (!target && createFocus.member) target=Array.prototype.find.call(dom.createPanel.querySelectorAll('input[data-create-member]'),function(input){return input.value===createFocus.member;});
        if(target && !target.disabled) target.focus({preventScroll:true});
      },0);
      return;
    }
    renderConversation(false);
  }
  function renderCreatePanel(){
    var panel=el('form','org-workspaces-create-panel'); panel.id='org-workspaces-create-form';
    panel.addEventListener('submit',submitCreate);
    panel.appendChild(el('h3','org-workspaces-create-heading','新建工作空间'));
    panel.appendChild(el('p','org-workspaces-create-note','先设置空间名称、负责人和成员；负责人会自动加入成员。执行环境按任务需要申请。'));
    var nameField=el('div','org-workspaces-field'); var nameLabel=el('label','', '名称'); nameLabel.htmlFor='org-workspaces-create-name'; nameField.appendChild(nameLabel); var name=el('input'); name.id='org-workspaces-create-name'; name.name='name'; name.maxLength=120; name.required=true; name.placeholder='例如：产品研发'; name.value=createDraft.name; name.addEventListener('input',function(){createDraft.name=name.value;}); nameField.appendChild(name); panel.appendChild(nameField);
    var leaderField=el('div','org-workspaces-field'); var leaderLabel=el('label','','负责人'); leaderLabel.htmlFor='org-workspaces-create-leader'; leaderField.appendChild(leaderLabel);
    var leader=el('select'); leader.id='org-workspaces-create-leader'; leader.name='leaderBotId'; leader.required=true;
    model.bots.forEach(function(bot){var option=el('option','',bot.name);option.value=bot.id;option.textContent=bot.name+(bot.unsupportedReason?' · 暂不可用':'');leader.appendChild(option);});
    if (!createDraft.leaderBotId || !botById(createDraft.leaderBotId)) createDraft.leaderBotId=model.bots[0] ? model.bots[0].id : '';
    leader.value=createDraft.leaderBotId; leader.addEventListener('change',function(){createDraft.leaderBotId=leader.value;syncCreateMembers(panel);}); leaderField.appendChild(leader); panel.appendChild(leaderField);
    var membersField=el('fieldset','org-workspaces-field'); membersField.appendChild(el('legend','','成员'));
    var memberList=el('div','org-workspaces-member-list');
    model.bots.forEach(function(bot){
      var label=el('label','org-workspaces-member-option'); var check=el('input'); check.type='checkbox';check.value=bot.id;check.dataset.createMember='true';check.checked=createDraft.memberBotIds.indexOf(bot.id)>=0 || bot.id===createDraft.leaderBotId;check.addEventListener('change',function(){createDraft.memberBotIds=checkedMembers(panel);}); label.append(check,el('span','',bot.name)); memberList.appendChild(label);
    });
    if (!model.bots.length) memberList.appendChild(el('p','org-workspaces-muted','当前没有可加入的 Bot。'));
    membersField.appendChild(memberList); panel.appendChild(membersField);
    panel.appendChild(el('p','org-workspaces-muted','共享记忆和私有记忆在空间对话中按权限分别管理。'));
    var actions=el('div','org-workspaces-form-actions'); var cancel=button('org-workspaces-create-cancel','', '取消'); cancel.addEventListener('click',function(){ if(model.spaces.length){showCreate=false;renderMain();} }); var submit=button('org-workspaces-create-submit','org-workspaces-send','创建空间'); submit.type='submit';submit.disabled=!model.bots.length;actions.append(cancel,submit);panel.appendChild(actions);
    dom.main.appendChild(panel); syncCreateMembers(panel);
    dom.createName=name; dom.createLeader=leader; dom.createPanel=panel;
  }
  function checkedMembers(panel){
    return Array.prototype.map.call(panel.querySelectorAll('input[data-create-member]:checked'),function(input){return input.value;});
  }
  function syncCreateMembers(panel){
    if (!panel) return;
    var leader=panel.querySelector('#org-workspaces-create-leader'); var leaderId=leader && leader.value || '';
    Array.prototype.forEach.call(panel.querySelectorAll('input[data-create-member]'),function(input){
      if (input.value===leaderId){input.checked=true;input.disabled=true;} else input.disabled=false;
    });
    createDraft.memberBotIds=checkedMembers(panel); if (leaderId && createDraft.memberBotIds.indexOf(leaderId)<0) createDraft.memberBotIds.push(leaderId);
  }
  function focusCreateName(){ setTimeout(function(){if(dom.createName && !dom.createName.disabled)dom.createName.focus();},0); }
  function submitCreate(event){
    event.preventDefault();
    if (!model.bots.length) return;
    var name=(dom.createName && dom.createName.value || '').trim(),leader=dom.createLeader && dom.createLeader.value || '',members=checkedMembers(dom.createPanel);
    if (!name || !leader) { setStatus('请填写空间名称并选择负责人。','error'); if(dom.createName && !name)dom.createName.focus(); return; }
    if (members.indexOf(leader)<0) members.push(leader);
    var ticket=lifeEpoch; var submit=dom.createPanel.querySelector('#org-workspaces-create-submit'); if(submit)submit.disabled=true;setStatus('正在创建空间…');
    apiCall('orgWorkspaceCreate',{name:name,leaderBotId:leader,memberBotIds:members}).then(function(next){
      if(!open || ticket!==lifeEpoch)return;
      model=normalizeState(next);createDraft={name:'',leaderBotId:'',memberBotIds:[]};showCreate=false;ensureCurrent();renderSpaces();renderMain();setStatus('空间已创建。','ok');loadCurrentView(ticket);
    }).catch(function(error){setStatus('创建失败：'+safeText(error && error.message,error),'error');if(submit)submit.disabled=false;});
  }
  function renderConversation(loading){
    var before=rememberComposer(),space=currentSpace(),bot=currentBot(),unsupported=activeUnsupported();
    dom.main.replaceChildren();
    if(!space){ renderCreatePanel(); return; }
    var head=el('header','org-workspaces-chat-head'); head.id='org-workspaces-chat-head';
    head.appendChild(avatarFor(bot || botById(space.leaderBotId),'list'));
    var heading=el('div','org-workspaces-chat-heading');heading.appendChild(el('span','org-workspaces-chat-name',space.name));heading.appendChild(el('span','org-workspaces-chat-meta',(bot?bot.name:'未选择 Bot')+' · '+(current.mode==='private'?'私聊':'群聊')+' · 负责人 '+leaderName(space)));head.appendChild(heading);
    var controls=el('div','org-workspaces-controls');
    var selector=el('select');selector.id='org-workspaces-bot';selector.setAttribute('aria-label','选择空间 Bot');space.memberBotIds.forEach(function(id){var member=botById(id);if(!member)return;var option=el('option','',member.name+(member.unsupportedReason?' · 暂不可用':''));option.value=id;selector.appendChild(option);});selector.value=current.botId;selector.addEventListener('change',function(){selectBot(selector.value);});controls.appendChild(selector);
    var modes=el('div','org-workspaces-mode');modes.setAttribute('role','group');modes.setAttribute('aria-label','对话模式');['group','private'].forEach(function(mode){var label=mode==='group'?'群聊':'私聊';var modeButton=button('org-workspaces-mode-'+mode,'',label);modeButton.setAttribute('aria-pressed',String(current.mode===mode));modeButton.addEventListener('click',function(){selectMode(mode);});modes.appendChild(modeButton);});controls.appendChild(modes);head.appendChild(controls);dom.main.appendChild(head);
    var unsupportedNode=el('p','org-workspaces-unsupported');unsupportedNode.id='org-workspaces-unsupported';unsupportedNode.hidden=!unsupported;unsupportedNode.textContent=unsupported?'该 Bot 当前不可用：'+unsupported:'';dom.main.appendChild(unsupportedNode);
    var messages=el('div','org-workspaces-messages');messages.id='org-workspaces-messages';
    if(loading){messages.appendChild(el('p','org-workspaces-chat-empty','正在读取这个范围的会话…'));}
    else if(!pane || !pane.messages.length){messages.appendChild(el('p','org-workspaces-chat-empty','这个空间还没有消息。可以从下方开始交办；群聊默认由负责人响应。'));}
    else pane.messages.forEach(function(message){messages.appendChild(renderMessage(message));});
    dom.main.appendChild(messages);
    var running=activeRun();var progress=el('div','org-workspaces-progress');progress.id='org-workspaces-progress';var progressText='';
    if(running)progressText=(currentBot()?currentBot().name:'空间 Bot')+'正在处理这条空间消息 · '+statusLabel(running.status);else if(pane && pane.runs.length){var latest=pane.runs[pane.runs.length-1];if(latest && latest.status==='failed')progressText='上次执行失败：'+(latest.error || '请查看错误后重试');else if(latest && latest.status==='cancelled')progressText='上次执行已取消';else if(latest && latest.status==='interrupted')progressText='上次执行在中断后保留';}
    if(progressText){progress.appendChild(el('span','org-workspaces-progress-dot'));progress.appendChild(el('span','',progressText));}else progress.hidden=true;dom.main.appendChild(progress);
    if(!loading && pane) renderMemory();
    var composer=el('div','org-workspaces-composer');composer.id='org-workspaces-composer';var textarea=el('textarea');textarea.id='org-workspaces-composer-input';textarea.rows=1;textarea.maxLength=8000;textarea.placeholder=unsupported?'该 Bot 暂不可用':'在这个空间里说点什么…';textarea.value=drafts[conversationKey()] || '';textarea.disabled=!!unsupported || !bridge || loading;textarea.addEventListener('input',function(){drafts[conversationKey()]=textarea.value;updateComposerControls();});textarea.addEventListener('compositionstart',function(){composing=true;});textarea.addEventListener('compositionend',function(){composing=false;if(refreshQueued){refreshQueued=false;loadState();}});textarea.addEventListener('keydown',function(event){if(event.isComposing || event.keyCode===229)return;if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();sendMessage();}});composer.appendChild(textarea);
    var send=button('org-workspaces-send','org-workspaces-send','发送');send.addEventListener('click',sendMessage);composer.appendChild(send);
    var stop=button('org-workspaces-stop','org-workspaces-stop','停止');stop.addEventListener('click',stopRun);composer.appendChild(stop);dom.main.appendChild(composer);dom.composer=textarea;dom.send=send;dom.stop=stop;dom.composerKey=conversationKey();updateComposerControls();
    if(before && before.key===conversationKey() && before.selection && before.selection.focused){setTimeout(function(){if(!dom.composer)return;dom.composer.focus({preventScroll:true});try{dom.composer.setSelectionRange(before.selection.start,before.selection.end);}catch(_){ }},0);}
    if(messages.scrollHeight>messages.clientHeight)messages.scrollTop=messages.scrollHeight;
  }
  function renderMessage(message){
    var role=message.role==='user'?'user':'assistant', wrap=el('article','org-workspaces-message');wrap.dataset.role=role;
    var speaker=message.speakerBotId ? botById(message.speakerBotId) : null;
    if(role==='user'){
      var userAvatar=el('span','org-workspaces-avatar');userAvatar.textContent='你';userAvatar.style.background='var(--accent,#5b8cff)';userAvatar.setAttribute('aria-hidden','true');wrap.appendChild(userAvatar);
    }else if(speaker)wrap.appendChild(avatarFor(speaker,'mini'));
    var content=el('div','org-workspaces-message-wrap');var metaLabel=role==='user'?'你':speaker?speaker.name:'空间 Bot';var meta=el('div','org-workspaces-message-meta',metaLabel+(formatTime(message.at)?' · '+formatTime(message.at):''));var bubble=el('div','org-workspaces-message-bubble',message.text);content.append(meta,bubble);wrap.appendChild(content);return wrap;
  }
  function updateComposerControls(){
    if(!dom.composer || !dom.send || !dom.stop)return;
    var unsupported=!!activeUnsupported(),loading=!pane,run=activeRun(),busy=!!sendBusy[conversationKey()] || !!run;
    dom.composer.disabled=unsupported || !bridge || loading;
    dom.send.disabled=unsupported || !bridge || loading || busy || !dom.composer.value.trim();
    dom.stop.hidden=!run;dom.stop.disabled=!run;
  }
  function renderMemory(){
    var details=el('details','org-workspaces-memory');details.id='org-workspaces-memory';details.open=memoryUi.open;details.addEventListener('toggle',function(){memoryUi.open=details.open;});
    var summary=el('summary','', '记忆 · 当前对话可用');details.appendChild(summary);var body=el('div','org-workspaces-memory-body');
    var toolbar=el('div','org-workspaces-memory-toolbar');toolbar.appendChild(el('span','org-workspaces-muted','仅显示当前 Bot 在此空间和私聊范围可读取的条目。'));var add=button('org-workspaces-memory-add','', '新增记忆');add.addEventListener('click',function(){memoryUi.editor={type:'new'};renderConversation(false);openMemoryDetails();});toolbar.appendChild(add);body.appendChild(toolbar);
    var list=el('div','org-workspaces-memory-list');var records=memoryRecords();if(!records.length)list.appendChild(el('p','org-workspaces-muted','当前没有可用记忆。'));records.forEach(function(item){list.appendChild(renderMemoryItem(item));});body.appendChild(list);
    if(memoryUi.editor)body.appendChild(renderMemoryEditor(memoryUi.editor));
    if(memoryUi.access)body.appendChild(renderMemoryAccess(memoryUi.access));
    details.appendChild(body);dom.main.appendChild(details);dom.memory=details;
  }
  function openMemoryDetails(){memoryUi.open=true;if(dom.memory)dom.memory.open=true;}
  function renderMemoryItem(item){
    var row=el('div','org-workspaces-memory-item');row.dataset.memoryId=idFor(item.id);var copy=el('div','org-workspaces-memory-copy');copy.appendChild(el('span','org-workspaces-memory-text',item.text));copy.appendChild(el('span','org-workspaces-memory-kind',memoryKindLabel(item.kind)+' · v'+String(item.version || 1)));row.appendChild(copy);
    var actions=el('div','org-workspaces-memory-actions');
    // A readable record can be returned to every audience member, while
    // mutations stay visible only to its current owner. The service repeats
    // this check; the UI must not invite an action that will be rejected.
    var editable=idFor(item.ownerBotId)===current.botId;
    if(editable){
      var edit=button('','', '编辑');edit.dataset.memoryAction='edit';edit.dataset.memoryId=idFor(item.id);edit.addEventListener('click',function(){memoryUi.editor={type:'edit',id:item.id,text:item.text,version:item.version};memoryUi.access=null;renderConversation(false);openMemoryDetails();});actions.appendChild(edit);
      if(item.kind==='space'||item.kind==='shared'){var access=button('','', '共享');access.dataset.memoryAction='access';access.dataset.memoryId=idFor(item.id);access.addEventListener('click',function(){memoryUi.access={id:item.id,version:item.version,kind:item.kind,readerBotIds:Array.isArray(item.readerBotIds)?item.readerBotIds.slice():[],writerBotIds:Array.isArray(item.writerBotIds)?item.writerBotIds.slice():[],allowedOrgSpaceIds:Array.isArray(item.allowedOrgSpaceIds)?item.allowedOrgSpaceIds.slice():null};memoryUi.editor=null;renderConversation(false);openMemoryDetails();});actions.appendChild(access);}
      var remove=button('','', '删除');remove.dataset.memoryAction='remove';remove.dataset.memoryId=idFor(item.id);remove.addEventListener('click',function(){removeMemory(item);});actions.appendChild(remove);
    }else actions.appendChild(el('span','org-workspaces-muted','只读'));
    row.appendChild(actions);return row;
  }
  function renderMemoryEditor(editor){
    var form=el('form','org-workspaces-memory-editor');form.id='org-workspaces-memory-editor';form.addEventListener('submit',function(event){event.preventDefault();saveMemoryEditor(editor);});
    var textLabel=el('label','org-workspaces-muted','内容');textLabel.htmlFor='org-workspaces-memory-text-input';form.appendChild(textLabel);var text=el('textarea');text.id='org-workspaces-memory-text-input';text.maxLength=8000;text.required=true;text.placeholder='写下这条记忆…';text.value=editor.text || '';text.addEventListener('input',function(){editor.text=text.value;});form.appendChild(text);
    if(editor.type==='new'){
      var field=el('div','org-workspaces-field');var kindLabel=el('label','','范围');kindLabel.htmlFor='org-workspaces-memory-kind';field.appendChild(kindLabel);var kind=el('select');kind.id='org-workspaces-memory-kind';[['bot','Bot 私有'],['bot-space','Bot × 空间'],['space','空间共享'],['shared','指定 Bot 共享']].forEach(function(item){var option=el('option','',item[1]);option.value=item[0];kind.appendChild(option);});kind.value=editor.kind || 'bot-space';kind.addEventListener('change',function(){editor.kind=kind.value;renderMemoryEditorReaders(form,editor);});field.appendChild(kind);form.appendChild(field);renderMemoryEditorReaders(form,editor);
    }
    var actions=el('div','org-workspaces-memory-editor-actions');var cancel=button('','', '取消');cancel.addEventListener('click',function(){memoryUi.editor=null;renderConversation(false);openMemoryDetails();});var save=button('','primary',editor.type==='new'?'新增':'保存');save.type='submit';actions.append(cancel,save);form.appendChild(actions);return form;
  }
  function renderMemoryEditorReaders(form,editor){
    var old=form.querySelector('.org-workspaces-memory-readers');if(old)old.remove();if(editor.kind!=='shared')return;var space=currentSpace(),memberIds=space?space.memberBotIds:[];if(!Array.isArray(editor.readerBotIds))editor.readerBotIds=memberIds.slice();var block=el('div','org-workspaces-field org-workspaces-memory-readers');block.appendChild(el('span','', '可读取的 Bot（需明确选择）'));var access=el('div','org-workspaces-access');memberIds.forEach(function(id){var bot=botById(id);if(!bot)return;var label=el('label');var check=el('input');check.type='checkbox';check.value=id;check.dataset.memoryReader='true';check.checked=editor.readerBotIds.indexOf(id)>=0;check.addEventListener('change',function(){editor.readerBotIds=Array.prototype.map.call(form.querySelectorAll('input[data-memory-reader]:checked'),function(input){return input.value;});});label.append(check,el('span','',bot.name));access.appendChild(label);});block.appendChild(access);form.insertBefore(block,form.querySelector('.org-workspaces-memory-editor-actions'));}
  function saveMemoryEditor(editor){
    var form=dom.main.querySelector('#org-workspaces-memory-editor');if(!form)return;var text=form.querySelector('textarea').value.trim();if(!text){setStatus('记忆内容不能为空。','error');return;}var command;
    if(editor.type==='edit')command={type:'revise',id:editor.id,text:text,expectedVersion:editor.version};
    else {var kind=(form.querySelector('#org-workspaces-memory-kind')||{}).value || 'bot-space',space=currentSpace(),owner=current.botId,readers=kind==='shared'?(editor.readerBotIds||[]):kind==='space'?(space?space.memberBotIds.slice():[]):[owner],writers=kind==='space'?(space?[space.leaderBotId]:[owner]):[owner];if(kind==='shared'&&!readers.length){setStatus('共享记忆需要至少选择一个读取 Bot。','error');return;}if(writers.some(function(id){return readers.indexOf(id)<0;}))writers=writers.filter(function(id){return readers.indexOf(id)>=0;});command={type:'remember',record:{id:'memory_'+uuid().replace(/[^A-Za-z0-9_-]/g,'').slice(0,60),kind:kind,ownerBotId:owner,orgSpaceId:(kind==='bot-space'||kind==='space')?(space&&space.id):null,text:text,readerBotIds:readers,writerBotIds:writers,allowedOrgSpaceIds:kind==='shared'?(space?[space.id]:[]):null,sourceRefs:[]}};}
    runMemoryCommand(command);
  }
  function renderMemoryAccess(access){
    var item=memoryRecords().filter(function(record){return record.id===access.id;})[0];if(!item)return el('div');var form=el('form','org-workspaces-memory-editor');form.id='org-workspaces-memory-access';form.addEventListener('submit',function(event){event.preventDefault();saveMemoryAccess(access,form);});form.appendChild(el('div','org-workspaces-muted','共享权限 · '+memoryKindLabel(item.kind)));var readerBlock=el('div','org-workspaces-field');readerBlock.appendChild(el('span','', '可读取的 Bot'));var readers=el('div','org-workspaces-access');var space=currentSpace();(space?space.memberBotIds:model.bots.map(function(bot){return bot.id;})).forEach(function(id){var bot=botById(id);if(!bot)return;var label=el('label');var check=el('input');check.type='checkbox';check.value=id;check.dataset.accessReader='true';check.checked=access.readerBotIds.indexOf(id)>=0;check.addEventListener('change',function(){access.readerBotIds=Array.prototype.map.call(form.querySelectorAll('input[data-access-reader]:checked'),function(input){return input.value;});});label.append(check,el('span','',bot.name));readers.appendChild(label);});readerBlock.appendChild(readers);form.appendChild(readerBlock);var writerBlock=el('div','org-workspaces-field');writerBlock.appendChild(el('span','', '可修改的 Bot'));var writers=el('div','org-workspaces-access');(space?space.memberBotIds:[]).forEach(function(id){var bot=botById(id);if(!bot)return;var label=el('label');var check=el('input');check.type='checkbox';check.value=id;check.dataset.accessWriter='true';check.checked=access.writerBotIds.indexOf(id)>=0;check.addEventListener('change',function(){access.writerBotIds=Array.prototype.map.call(form.querySelectorAll('input[data-access-writer]:checked'),function(input){return input.value;});});label.append(check,el('span','',bot.name));writers.appendChild(label);});writerBlock.appendChild(writers);form.appendChild(writerBlock);var actions=el('div','org-workspaces-memory-editor-actions');var cancel=button('','', '取消');cancel.addEventListener('click',function(){memoryUi.access=null;renderConversation(false);openMemoryDetails();});var save=button('','primary','保存权限');save.type='submit';actions.append(cancel,save);form.appendChild(actions);return form;
  }
  function saveMemoryAccess(access,form){
    var readers=Array.prototype.map.call(form.querySelectorAll('input[data-access-reader]:checked'),function(input){return input.value;}),writers=Array.prototype.map.call(form.querySelectorAll('input[data-access-writer]:checked'),function(input){return input.value;});if(writers.some(function(id){return readers.indexOf(id)<0;})){setStatus('可修改的 Bot 必须同时拥有读取权限。','error');return;}runMemoryCommand({type:'set-access',id:access.id,readerBotIds:readers,writerBotIds:writers,allowedOrgSpaceIds:access.kind==='shared'?(currentSpace()?[currentSpace().id]:[]):null,expectedVersion:access.version});}
  function removeMemory(item){
    if (typeof root.confirm==='function' && !root.confirm('删除这条记忆？删除后会保留版本墓碑，不能恢复正文。')) return;
    runMemoryCommand({type:'remove',id:item.id,expectedVersion:item.version});
  }
  function runMemoryCommand(command){
    var ticket=lifeEpoch;setStatus('正在更新记忆…');
    apiCall('orgWorkspaceMemory',{spaceId:current.spaceId,botId:current.botId,command:command}).then(function(){
      if(!open||ticket!==lifeEpoch)return;memoryUi.editor=null;memoryUi.access=null;setStatus('记忆已更新。','ok');return loadCurrentView(ticket);
    }).catch(function(error){setStatus('记忆更新失败：'+safeText(error && error.message,error),'error');});
  }
  function selectSpace(id){
    var space=spaceById(id);if(!space)return;rememberComposer();view='chat';syncViewSwitch();current={spaceId:space.id,botId:space.leaderBotId,mode:'group'};pane=null;showCreate=false;viewEpoch++;renderSpaces();renderMain();notifySelection();loadCurrentView(lifeEpoch);
  }
  function clearSelection(){
    // An empty or invalid persisted space must clear the old pane before the
    // host can render again. Keep its draft keyed to the old conversation,
    // but make every send/stop path fail closed against that old scope.
    rememberComposer();view='chat';syncViewSwitch();current={spaceId:'',botId:'',mode:'group'};pane=null;showCreate=false;viewEpoch++;renderSpaces();renderMain();notifySelection();
  }
  function selectBot(id){
    var space=currentSpace();if(!space||space.memberBotIds.indexOf(id)<0)return;rememberComposer();current.botId=id;pane=null;viewEpoch++;renderSpaces();renderMain();notifySelection();loadCurrentView(lifeEpoch);
  }
  function selectMode(mode){
    if(mode!=='group'&&mode!=='private')return;rememberComposer();current.mode=mode;pane=null;viewEpoch++;renderMain();notifySelection();loadCurrentView(lifeEpoch);
  }
  function notifySelection(){
    if(typeof onSelectionChange!=='function')return;
    try{onSelectionChange({spaceId:current.spaceId,botId:current.botId,mode:current.mode});}catch(_){ }
  }
  function loadCurrentView(ticket){
    if(!open || ticket!==lifeEpoch || !current.spaceId)return Promise.resolve();
    var viewTicket=++viewEpoch,key=conversationKey();setStatus('正在读取会话…');
    return apiCall('orgWorkspaceView',{spaceId:current.spaceId,botId:current.botId,mode:current.mode}).then(function(value){
      if(!open||ticket!==lifeEpoch||viewTicket!==viewEpoch)return value;
      pane=normalizeView(value);if(pane.spaceId)current.spaceId=pane.spaceId;if(pane.botId)current.botId=pane.botId;current.mode=pane.mode;
      var run=pane.runs.filter(function(item){return item.status==='running';}).slice(-1)[0];if(run)activeRuns[key]=run.runId;else delete activeRuns[key];setStatus('');renderSpaces();if(view==='chat')renderConversation(false);else renderMain();return value;
    }).catch(function(error){if(!open||ticket!==lifeEpoch||viewTicket!==viewEpoch)return;pane=null;setStatus('读取会话失败：'+safeText(error && error.message,error),'error');if(view==='chat')renderConversation(false);else renderMain();});
  }
  function loadDashboardSnapshot(ticket){
    if(!open || ticket!==lifeEpoch || view!=='dashboard') return Promise.resolve();
    var requestEpoch=++dashboardEpoch;
    var query=Object.assign({},dashboardQuery||{});
    // The dashboard bridge has its own projection and must be the only data
    // source while this view is open. Keep the initial query sparse: the host
    // decides whether an omitted botId means CEO or another default.
    if(!query.botId) delete query.botId;
    if(!query.view) delete query.view;
    dashboardSnapshot={loading:true};
    setStatus('正在读取 Bot 数据…');
    if(dashboardController&&typeof dashboardController.update==='function') dashboardController.update(dashboardSnapshot);
    return apiCall('botDashboardSnapshot',query).then(function(value){
      if(!open||ticket!==lifeEpoch||view!=='dashboard'||requestEpoch!==dashboardEpoch)return value;
      dashboardSnapshot=value&&typeof value==='object'?value:{ok:false,message:'Bot 数据返回无效。'};
      if(dashboardController&&typeof dashboardController.update==='function') dashboardController.update(dashboardSnapshot); else renderMain();
      setStatus('');
      return value;
    }).catch(function(error){
      if(!open||ticket!==lifeEpoch||view!=='dashboard'||requestEpoch!==dashboardEpoch)return;
      dashboardSnapshot={ok:false,code:error&&error.code,message:safeText(error&&error.message,error)||'读取 Bot 数据失败。'};
      if(dashboardController&&typeof dashboardController.update==='function') dashboardController.update(dashboardSnapshot); else renderMain();
      setStatus('读取 Bot 数据失败：'+safeText(error&&error.message,error),'error');
    });
  }
  function loadState(){
    if(!open)return Promise.resolve();var ticket=lifeEpoch,stateTicket=++stateEpoch,hadSpaces=model.spaces.length>0,requestedSpaceId=current.spaceId;stateBusy=true;setStatus('正在读取工作空间…');
    return apiCall('orgWorkspaceState').then(function(value){
      if(!open||ticket!==lifeEpoch||stateTicket!==stateEpoch)return value;model=normalizeState(value);
      if(inlineMounted && inlineSelectionRequired) current.spaceId=requestedSpaceId || '';
      ensureCurrent();stateBusy=false;renderSpaces();
      if(typeof onStateChange==='function'){try{onStateChange(model);}catch(_){ }}
      // A persisted space can disappear while its mode remains selected. The
      // inline host must stay on its explicit empty state; the modal's create
      // form is only appropriate when the user deliberately manages spaces.
      if(inlineMounted && inlineSelectionRequired && !currentSpace()){
        showCreate=false;renderMain();setStatus(model.spaces.length?'请选择一个空间。':'当前没有可用空间。');return value;
      }
      // An organization refresh can update the chart in place. The chart
      // controller preserves selected identity, scroll and node focus; a full
      // workspace render would unnecessarily discard that browsing context.
      if(view==='chart'&&!showCreate&&chartController&&typeof chartController.update==='function'){
        chartController.update(model);setStatus('');return value;
      }
      // A service event can create the first space while the empty form is
      // still open. Move into that space automatically; keep the form open
      // only when the user deliberately pressed “新建” with existing spaces.
      // The organization view has its own empty state and must never be
      // replaced by the chat creation form.
      if(!model.spaces.length && view==='chart'){showCreate=false;renderMain();setStatus('');}
      else if(!model.spaces.length){showCreate=true;renderMain();setStatus('先创建一个空间，再开始群聊。');}
      else if(showCreate && !hadSpaces){showCreate=false;if(view==='chart')renderMain();else {renderConversation(true);loadCurrentView(ticket);}}
      else if(showCreate)renderMain();
      else if(view==='chart')renderMain();
      else {renderConversation(true);loadCurrentView(ticket);}
      return value;
    }).catch(function(error){if(!open||ticket!==lifeEpoch||stateTicket!==stateEpoch)return;stateBusy=false;var message='读取工作空间失败：'+safeText(error && error.message,error);model={revision:0,bots:[],spaces:[],error:message};pane=null;renderSpaces();if(view==='chart'){showCreate=false;destroyChart();renderMain();setStatus(message,'error');}else{showCreate=true;renderMain();setStatus(message,'error');}});
  }
  function sendMessage(){
    if(!dom.composer||!current.spaceId||activeUnsupported()||sendBusy[conversationKey()]||activeRun())return;var text=dom.composer.value.trim();if(!text)return;var key=conversationKey(),ticket=lifeEpoch,requestId=uuid(),selection={spaceId:current.spaceId,botId:current.botId,mode:current.mode};drafts[key]='';dom.composer.value='';sendBusy[key]=true;updateComposerControls();setStatus('已提交，等待空间 Bot 响应…');
    apiCall('orgWorkspaceSend',{spaceId:selection.spaceId,botId:selection.botId,mode:selection.mode,text:text,requestId:requestId}).then(function(result){if(result&&result.runId)activeRuns[key]=idFor(result.runId);if(result&&result.duplicate)setStatus('已恢复这条请求的执行状态。');if(open&&ticket===lifeEpoch&&conversationKey()===key)return loadCurrentView(ticket);return result;}).catch(function(error){
      // Do not replace a draft typed after the request, and do not put text
      // into a different pane. A failed request is still kept for a return to
      // its original pane, but only the empty same-pane composer is restored.
      if (drafts[key] === '') drafts[key]=text;
      if(open&&ticket===lifeEpoch&&conversationKey()===key&&dom.composer&&dom.composerKey===key&&!dom.composer.value){dom.composer.value=text;drafts[key]=text;updateComposerControls();}
      setStatus('发送失败：'+safeText(error && error.message,error),'error');
    }).then(function(){sendBusy[key]=false;updateComposerControls();});
  }
  function stopRun(){
    var key=conversationKey(),run=activeRun();if(!run)return;var ticket=lifeEpoch;dom.stop.disabled=true;setStatus('正在停止…');apiCall('orgWorkspaceStop',{runId:run.runId}).then(function(){delete activeRuns[key];setStatus('已请求停止这条执行。','ok');return loadCurrentView(ticket);}).catch(function(error){setStatus('停止失败：'+safeText(error && error.message,error),'error');}).then(updateComposerControls);
  }
  function createInlineSurface(host){
    inlineRoot=el('div','org-workspaces-inline'); inlineRoot.id='org-workspaces-inline';
    var bar=el('div','org-workspaces-inline-bar');
    var copy=el('div','org-workspaces-inline-copy');
    copy.appendChild(el('span','org-workspaces-inline-kicker','空间模式'));
    copy.appendChild(el('span','org-workspaces-inline-count','请选择一个空间'));
    var select=el('select'); select.id='org-workspaces-inline-space'; select.setAttribute('aria-label','选择空间');
    select.addEventListener('change',function(){selectSpace(select.value);});
    var status=el('span','org-workspaces-inline-status'); status.id='org-workspaces-inline-status'; status.setAttribute('role','status'); status.setAttribute('aria-live','polite');
    bar.append(copy,select,status); inlineRoot.append(bar,dom.main); host.appendChild(inlineRoot); inlineSpaceSelect=select; dom.inlineStatus=status; renderInlineSpaceSelect();
  }
  function mountInline(options){
    if(!initialized || !options || !options.host)return false;
    if(inlineMounted){
      var hasSpaceId=Object.prototype.hasOwnProperty.call(options,'spaceId');
      if(hasSpaceId && String(options.spaceId || '')!==current.spaceId){
        var requestedSpaceId=String(options.spaceId || '');
        if(requestedSpaceId && spaceById(requestedSpaceId)) selectSpace(requestedSpaceId);
        else clearSelection();
      } else if(options.botId && options.botId!==current.botId) selectBot(options.botId);
      return true;
    }
    if(open) closeDialog();
    focusBefore=document.activeElement;
    onStateChange=typeof options.onStateChange==='function'?options.onStateChange:onStateChange;
    onSelectionChange=typeof options.onSelectionChange==='function'?options.onSelectionChange:onSelectionChange;
    inlineMounted=true; inlineHost=options.host; inlineSelectionRequired=options.requireSpace!==false;
    view='chat'; syncViewSwitch(); open=true; lifeEpoch++; viewEpoch++; stateEpoch++; showCreate=false; pane=null; memoryUi={open:false,editor:null,access:null};
    current={spaceId:idFor(options.spaceId),botId:idFor(options.botId),mode:options.mode==='private'?'private':'group'};
    createInlineSurface(inlineHost); renderSpaces(); renderMain(); loadState();
    return true;
  }
  function unmountInline(options){
    options=options||{};
    if(!inlineMounted)return false;
    rememberComposer();
    if(inlineRoot && inlineRoot.parentNode) inlineRoot.parentNode.removeChild(inlineRoot);
    if(dom.layout && dom.main && dom.main.parentNode!==dom.layout) dom.layout.appendChild(dom.main);
    inlineMounted=false; inlineHost=null; inlineRoot=null; inlineSpaceSelect=null; inlineSelectionRequired=false; dom.inlineStatus=null;
    open=false; lifeEpoch++; viewEpoch++; stateEpoch++; dashboardEpoch++; destroyChart(); destroyDashboard(); dashboardSnapshot=null; dashboardQuery=null; pane=null; setStatus('');
    if(!options.keepSession)inlineResume=null;
    return true;
  }
  function addMember(spaceId,botId){
    var ticket=lifeEpoch;
    return apiCall('orgWorkspaceAddMember',{spaceId:idFor(spaceId),botId:idFor(botId),expectedOrganizationRevision:model.organizationRevision}).then(function(next){
      if(!open||ticket!==lifeEpoch)return next;
      model=normalizeState(next);ensureCurrent();renderSpaces();renderMain();if(typeof onStateChange==='function'){try{onStateChange(model);}catch(_){ }};notifySelection();return next;
    });
  }
  function refreshSnapshot(){
    return apiCall('orgWorkspaceState').then(function(value){
      model=normalizeState(value); if(typeof onStateChange==='function'){try{onStateChange(model);}catch(_){ }} return model;
    });
  }
  function openDialog(options){
    if(!initialized)return;
    if(inlineMounted){
      inlineResume={host:inlineHost,spaceId:current.spaceId,botId:current.botId,mode:current.mode,requireSpace:inlineSelectionRequired,onStateChange:onStateChange,onSelectionChange:onSelectionChange};
      unmountInline({keepSession:true});
      // Keep the main-window scope frozen while the modal temporarily browses
      // another space. mountInline(resume) restores the callback on close.
      onSelectionChange=null;
    }
    var opener=options&&options.opener;
    focusBefore=opener&&opener.isConnected&&typeof opener.focus==='function'&&!opener.hidden?opener:document.activeElement;
    var requestedView=options&&options.view;
    view=requestedView==='graph'||requestedView==='chart'?'chart':requestedView==='dashboard'?'dashboard':'chat';
    dashboardQuery=null;
    if(view==='dashboard'){
      dashboardQuery={};
      if(options&&options.dashboardQuery&&typeof options.dashboardQuery==='object') dashboardQuery=Object.assign({},options.dashboardQuery);
      if(options&&Object.prototype.hasOwnProperty.call(options,'botId')&&options.botId) dashboardQuery.botId=idFor(options.botId);
    }
    syncViewSwitch();open=true;lifeEpoch++;dashboardEpoch++;showCreate=false;pane=null;dashboardSnapshot=null;memoryUi={open:false,editor:null,access:null};dom.overlay.hidden=false;dom.overlay.setAttribute('aria-hidden','false');
    if(view==='dashboard'){renderMain();loadDashboardSnapshot(lifeEpoch);}else{renderSpaces();renderMain();loadState();}
    setTimeout(function(){if(dom.close)dom.close.focus();},0);
  }
  function closeDialog(){
    if(inlineMounted){unmountInline();return;}
    if(!open)return;rememberComposer();open=false;lifeEpoch++;viewEpoch++;stateEpoch++;dashboardEpoch++;destroyChart();destroyDashboard();dashboardSnapshot=null;dashboardQuery=null;dom.overlay.hidden=true;dom.overlay.setAttribute('aria-hidden','true');setStatus('');var entry=document.getElementById('org-workspaces-open');var target=(focusBefore&&focusBefore.isConnected?focusBefore:null)||(entry&&entry.isConnected?entry:null);if(target&&typeof target.focus==='function')target.focus();focusBefore=null;
    if(inlineResume){var resume=inlineResume;inlineResume=null;mountInline(resume);}
  }
  function handleChanged(){
    if(!open)return;if(composing){refreshQueued=true;return;}rememberComposer();if(view==='dashboard'){loadDashboardSnapshot(lifeEpoch);return;}loadState();
  }
  function init(options){
    if(initialized)return root.OpenBotOrgWorkspaces;initialized=true;
    var config=options&&options.bridge!==undefined?options:null;
    bridge=config?config.bridge:(options||root.grokbot||null);
    onOpenBot=config&&typeof config.onOpenBot==='function'?config.onOpenBot:null;
    onStateChange=config&&typeof config.onStateChange==='function'?config.onStateChange:onStateChange;
    onSelectionChange=config&&typeof config.onSelectionChange==='function'?config.onSelectionChange:onSelectionChange;
    createModal();var entry=document.getElementById('org-workspaces-open');if(entry)entry.addEventListener('click',openDialog);document.addEventListener('keydown',function(event){if(!open||inlineMounted)return;if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();closeDialog();}});
    if(bridge&&typeof bridge.onOrgWorkspaceChanged==='function'){try{unsubscribe=bridge.onOrgWorkspaceChanged(handleChanged);}catch(_){unsubscribe=null;}}
    return root.OpenBotOrgWorkspaces;
  }
  root.OpenBotOrgWorkspaces={init:init,open:openDialog,close:closeDialog,mountInline:mountInline,unmountInline:unmountInline,
    select:function(options){options=options||{};if(Object.prototype.hasOwnProperty.call(options,'spaceId')&&String(options.spaceId||'')!==current.spaceId){var requestedSpaceId=String(options.spaceId||'');if(requestedSpaceId&&spaceById(requestedSpaceId))selectSpace(requestedSpaceId);else clearSelection();}else if(options.botId&&options.botId!==current.botId)selectBot(options.botId);if(options.mode)selectMode(options.mode);},
    addMember:addMember,refresh:refreshSnapshot,getSnapshot:function(){return JSON.parse(JSON.stringify(model));},getSelection:function(){return {spaceId:current.spaceId,botId:current.botId,mode:current.mode};}};
})(window);
