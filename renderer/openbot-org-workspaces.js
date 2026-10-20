(function(root){
  'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
  // Compatibility for known system-owned unsupportedReason fields from workspace/meeting services.
  // Unknown and custom reasons remain source data; availability checks keep the original value.
  function reasonLabel(value){
    var copy=[
      ["该Bot的CLI/智能体会话尚未支持工作空间隔离，请选择API Bot。","This Bot’s CLI or agent session does not support space isolation yet. Choose an API Bot."],
      ["远端Bot尚未接通工作空间会话。","Remote Bots do not support space conversations yet."],
      ["会议暂不支持 CLI 或绑定智能体，请选择本机 API Bot。","Meetings do not support CLI or bound agents yet. Choose a local API Bot."],
      ["会议暂不支持远端或节点 Bot，请选择本机 API Bot。","Meetings do not support remote or node Bots yet. Choose a local API Bot."],
      ["会议不支持这个 Harness，请为 Bot 选择 DSH、Pi 或 legacy。","Meetings do not support this runtime. Choose DSH, Pi, or legacy for this Bot."]
    ];
    for(var i=0;i<copy.length;i++)if(value===copy[i][0])return tr(copy[i][0],copy[i][1]);
    return value;
  }
  function countLabel(value,zh,one,many){
    var english=typeof window==='object'&&window.OpenBotI18n&&window.OpenBotI18n.locale==='en';
    return english?new Intl.NumberFormat('en').format(Number(value))+' '+(Number(value)===1?one:(many||one+'s')):value+zh;
  }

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
  var model = { revision:0, bots:[], spaces:[], instances:[] };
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
  // Workspace Meta Profile is an independent, portable definition. Keep its
  // editor draft keyed by space so switching spaces never moves unsaved text
  // or role assignments into another workspace.
  var profileUi = { open:false, loading:false, saving:false, casConflict:false, spaceId:'', record:null, draft:null, imported:null };
  var profileDrafts = Object.create(null);
  var profileTicket = 0;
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
    if (!bridge || typeof bridge[name] !== 'function') return Promise.reject(new Error(tr('工作空间服务尚未连接，请使用桌面版或重新连接节点。',"Spaces service is disconnected. Use the desktop app or reconnect the node.")));
    var result;
    try { result = args === undefined ? bridge[name]() : bridge[name](args); }
    catch (error) { return Promise.reject(error); }
    return Promise.resolve(result).then(function(value){
      if (value && value.ok === false) {
        var error = new Error(value.message || tr('工作空间请求失败',"Spaces request failed"));
        if (value.code) error.code = value.code;
        throw error;
      }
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
  function instanceFor(spaceOrId, botId){
    var spaceId=spaceOrId&&typeof spaceOrId==='object'?idFor(spaceOrId.id):idFor(spaceOrId),key=idFor(botId);
    if(!spaceId||!key||!Array.isArray(model.instances))return null;
    for(var i=0;i<model.instances.length;i++){
      var instance=model.instances[i];
      if(instance.spaceId===spaceId&&instance.botId===key)return instance;
    }
    return null;
  }
  // Class records are the directory source; an explicit space is required
  // before an instance can overlay its display identity. This keeps a card
  // rendered for space A from accidentally borrowing the current space B.
  function botForSpace(spaceOrId, botId){
    var classBot=botById(botId),instance=instanceFor(spaceOrId,botId);
    if(!classBot||!instance)return classBot;
    var scoped={id:classBot.id,name:safeText(instance.name,classBot.name),avatar:safeText(instance.avatar,classBot.avatar),
      color:safeColor(instance.color||classBot.color),model:safeText(instance.model),harness:safeText(instance.harness),
      instanceId:instance.instanceId,workspaceInstanceRevision:instance.revision,spaceId:instance.spaceId,classId:classBot.id};
    if(classBot.tags)scoped.tags=classBot.tags;
    if(instance.unsupportedReason)scoped.unsupportedReason=safeText(instance.unsupportedReason);
    else if(classBot.unsupportedReason)scoped.unsupportedReason=classBot.unsupportedReason;
    return scoped;
  }
  function normalizeState(value){
    value = value && typeof value === 'object' ? value : {};
    var next = { revision:Number.isSafeInteger(value.revision) ? value.revision : 0,
      organizationRevision:Number.isSafeInteger(value.organizationRevision) ? value.organizationRevision : 0,
      primaryBotId:idFor(value.primaryBotId), bots:[], spaces:[], instances:[], organization:null };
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
        id:idFor(raw.id), name:safeText(raw.name, tr('未命名空间',"Untitled space")), leaderBotId:leader,
        memberBotIds:members, groupConversationId:idFor(raw.groupConversationId), tags:Array.isArray(raw.tags) ? raw.tags.slice() : []
      });
    });
    var seenInstanceIds=Object.create(null),seenInstancePairs=Object.create(null);
    (Array.isArray(value.instances) ? value.instances : []).forEach(function(raw){
      if(!raw||typeof raw!=='object')return;
      var instanceId=idFor(raw.instanceId).slice(0,300),spaceId=idFor(raw.spaceId),botId=idFor(raw.botId),classBot=botByIdFrom(next.bots,botId),space=null;
      for(var i=0;i<next.spaces.length;i++)if(next.spaces[i].id===spaceId){space=next.spaces[i];break;}
      if(!instanceId||!spaceId||!botId||!classBot||!space||space.memberBotIds.indexOf(botId)<0)return;
      var pair=spaceId+'\0'+botId;if(seenInstanceIds[instanceId]||seenInstancePairs[pair])return;
      seenInstanceIds[instanceId]=true;seenInstancePairs[pair]=true;
      var item={instanceId:instanceId,spaceId:spaceId,botId:botId,
        revision:Number.isSafeInteger(raw.revision)&&raw.revision>=0?raw.revision:0,
        name:safeText(raw.name,classBot.name).slice(0,120),avatar:safeText(raw.avatar,classBot.avatar).slice(0,300),
        color:/^#[0-9a-f]{6}$/i.test(String(raw.color||''))?String(raw.color):classBot.color,
        model:Object.prototype.hasOwnProperty.call(raw,'model')?safeText(raw.model).slice(0,160):classBot.model,
        harness:Object.prototype.hasOwnProperty.call(raw,'harness')?safeText(raw.harness).slice(0,80):classBot.harness};
      if(Object.prototype.hasOwnProperty.call(raw,'unsupportedReason'))item.unsupportedReason=safeText(raw.unsupportedReason).slice(0,300);
      next.instances.push(item);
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
  function currentBot(){ return botForSpace(current.spaceId,current.botId); }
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
    var bot = space && botForSpace(space,space.leaderBotId);
    return bot ? bot.name : tr('未指定负责人',"No lead assigned");
  }
  function statusLabel(status){
    return ({running:tr('执行中',"Running"),done:tr('已完成',"Completed"),cancelled:tr('已取消',"Canceled"),failed:tr('失败',"Failed"),interrupted:tr('已中断',"Interrupted")})[status] || tr('处理中',"Processing");
  }
  function formatTime(value){
    if (value === undefined || value === null || value === '') return '';
    var date = new Date(value);
    if (isNaN(date.getTime())) return '';
    try { return date.toLocaleTimeString(root.OpenBotI18n ? root.OpenBotI18n.locale : 'zh-CN', {hour:'2-digit',minute:'2-digit'}); }
    catch (_) { return ''; }
  }
  function memoryKindLabel(kind){
    return ({bot:tr('Bot 私有',"Private to Bot"), 'bot-space':tr('Bot × 空间',"Bot × Space"), space:tr('空间共享',"Shared in space"), shared:tr('指定 Bot 共享',"Shared with selected Bots")})[kind] || tr('记忆',"Memory");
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
    return bot && bot.unsupportedReason ? reasonLabel(bot.unsupportedReason) : '';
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
      unavailable.appendChild(el('strong','', tr('组织图暂不可用',"Organization chart unavailable")));
      unavailable.appendChild(el('span','', model.error));
      var retry=button('org-chart-retry','', tr('重试',"Retry"));retry.addEventListener('click',function(){loadState();});unavailable.appendChild(retry);host.appendChild(unavailable);return;
    }
    if (!root.OpenBotOrgChart || typeof root.OpenBotOrgChart.mount !== 'function'){
      host.appendChild(el('p','org-workspaces-error',tr('组织图模块未加载，请重新打开工作空间。',"Organization chart did not load. Reopen Spaces.")));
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
      host.appendChild(el('p','org-workspaces-error',tr('Bot 数据模块未加载，请重新打开工作空间。',"Bot data module did not load. Reopen Spaces.")));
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
    var title = el('h2','org-workspaces-title',tr('工作空间',"Spaces")); title.id='org-workspaces-title';
    var subtitle = el('p','org-workspaces-subtitle',tr('按空间组织 Bot 与群聊，记忆和会话由当前范围隔离。',"Organize Bots and group chats by space, with separate conversations and memory for each scope.")); subtitle.id='org-workspaces-subtitle';
    heading.append(title,subtitle);
    var viewSwitch = el('div','org-workspaces-view-switch'); viewSwitch.setAttribute('role','tablist'); viewSwitch.setAttribute('aria-label',tr('工作空间视图',"Spaces view"));
    var chatView = button('org-workspaces-view-chat','', tr('对话',"Chat")); chatView.dataset.view='chat'; chatView.setAttribute('role','tab'); chatView.setAttribute('aria-selected','true'); chatView.addEventListener('click',function(){setView('chat');});
    var chartView = button('org-workspaces-view-chart','', tr('组织图',"Organization chart")); chartView.dataset.view='chart'; chartView.setAttribute('role','tab'); chartView.setAttribute('aria-selected','false'); chartView.addEventListener('click',function(){setView('chart');});
    var dashboardView = button('org-workspaces-view-dashboard','', tr('数据面板',"Dashboard")); dashboardView.dataset.view='dashboard'; dashboardView.setAttribute('role','tab'); dashboardView.setAttribute('aria-selected','false'); dashboardView.addEventListener('click',function(){setView('dashboard');});
    viewSwitch.append(chatView,chartView,dashboardView);
    var close = button('org-workspaces-close','org-workspaces-close','×'); close.setAttribute('aria-label',tr('关闭工作空间',"Close Spaces")); close.title=tr('关闭',"Close");
    header.append(heading,viewSwitch,close);
    var status = el('p','org-workspaces-status'); status.id='org-workspaces-status'; status.setAttribute('role','status'); status.setAttribute('aria-live','polite');
    var layout = el('div','org-workspaces-layout');
    var aside = el('aside','org-workspaces-spaces'); aside.setAttribute('aria-label',tr('空间列表',"Spaces list"));
    var spacesHead = el('div','org-workspaces-spaces-head');
    var spacesTitle = el('span','org-workspaces-spaces-title',tr('空间',"Space"));
    var newButton = button('org-workspaces-new','org-workspaces-new',tr('新建',"New"));
    spacesHead.append(spacesTitle,newButton);
    var spaceList = el('div','org-workspaces-space-list'); spaceList.id='org-workspaces-space-list';
    aside.append(spacesHead,spaceList);
    var main = el('main','org-workspaces-main'); main.id='org-workspaces-main';
    layout.append(aside,main);
    win.append(header,status,layout); overlay.appendChild(win); document.body.appendChild(overlay);
    dom.overlay=overlay;dom.window=win;dom.status=status;dom.spaceList=spaceList;dom.main=main;dom.layout=layout;dom.close=close;dom.newButton=newButton;dom.viewSwitch=viewSwitch;
    syncViewSwitch();
    close.addEventListener('click',closeDialog);
    newButton.addEventListener('click',function(){
      // “新建” is a workspace-management action. If the Profile editor is
      // open, preserve its draft by space and leave the editor before showing
      // the creation form; otherwise the profile branch in renderMain would
      // correctly keep winning over the requested form.
      if(profileUi.open){captureProfileForm();if(profileUi.spaceId&&profileUi.draft)profileDrafts[profileUi.spaceId]=profileUi.draft;profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;profileTicket++;}
      showCreate=true; renderMain(); focusCreateName();
    });
    overlay.addEventListener('click',function(event){ if (event.target === overlay) closeDialog(); });
  }
  function renderSpaces(){
    if (dom.spaceList){
      dom.spaceList.replaceChildren();
      if (!model.spaces.length) dom.spaceList.appendChild(el('p','org-workspaces-muted',tr('还没有空间',"No spaces yet")));
      else model.spaces.forEach(function(space){
        var item = button('','org-workspaces-space-item'); item.dataset.spaceId=space.id; item.setAttribute('aria-current',String(space.id === current.spaceId));
        item.appendChild(avatarFor(botForSpace(space,space.leaderBotId),'mini'));
        var copy=el('span','org-workspaces-space-copy'); copy.appendChild(el('span','org-workspaces-space-name',space.name)); copy.appendChild(el('span','org-workspaces-space-meta',tr('负责人 · ',"Lead · ")+leaderName(space))); item.appendChild(copy);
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
      var empty=el('option','',tr('没有可用空间',"No spaces available")); empty.value=''; inlineSpaceSelect.appendChild(empty);
      inlineSpaceSelect.value=''; inlineSpaceSelect.disabled=true;
    } else {
      model.spaces.forEach(function(space){
        var option=el('option','',space.name+' · '+countLabel(space.memberBotIds.length,' 个 Bot','Bot')); option.value=space.id; inlineSpaceSelect.appendChild(option);
      });
      inlineSpaceSelect.disabled=false; inlineSpaceSelect.value=current.spaceId || '';
    }
    if (inlineRoot){
      var count=inlineRoot.querySelector('.org-workspaces-inline-count');
      if (count) count.textContent=currentSpace() ? countLabel(currentSpace().memberBotIds.length,' 个 Bot','Bot') : tr('请选择一个空间',"Choose a space");
    }
  }
  function renderInlineEmpty(){
    dom.main.replaceChildren();
    dom.profilePanel=null;
    var panel=el('section','org-workspaces-inline-empty');
    panel.appendChild(el('h2','org-workspaces-empty-title',model.spaces.length?tr('选择一个空间',"Choose a space"):tr('还没有可用空间',"No spaces available yet")));
    panel.appendChild(el('p','org-workspaces-empty-note',model.spaces.length?tr('空间模式只显示所选空间的实际成员。请选择上方空间后开始这个空间的对话。',"Space mode shows only members of the selected space. Choose a space above to start chatting."):tr('当前没有空间成员范围；请先在工作空间中创建空间。',"No space is selected. Create a space in Spaces first.")));
    if (model.error) panel.appendChild(el('p','org-workspaces-error',model.error));
    dom.main.appendChild(panel);
  }
  function renderMain(){
    var active = document.activeElement;
    var createFocus = active && active.closest && active.closest('#org-workspaces-create-form') ? {
      id:active.id || '', member:active.dataset && active.dataset.createMember ? active.dataset.createMember : ''
    } : null;
    captureProfileForm();
    rememberComposer();
    destroyChart();
    destroyDashboard();
    if (dom.layout) dom.layout.classList.toggle('is-dashboard', view === 'dashboard');
    dom.main.replaceChildren();
    dom.profilePanel=null;
    if (view === 'dashboard' && !showCreate){
      renderDashboardView();
      return;
    }
    if (view === 'chart' && !showCreate){
      renderChartView();
      return;
    }
    if (profileUi.open){
      if (profileUi.loading){
        var loadingPanel=el('section','org-workspaces-profile-panel org-workspaces-profile-loading');
        loadingPanel.appendChild(el('h3','org-workspaces-profile-title',tr('Workspace Profile','Space Profile')));
        loadingPanel.appendChild(el('p','org-workspaces-chat-empty',tr('正在读取这个空间的 Profile…',"Loading this space's Profile…")));
        dom.main.appendChild(loadingPanel);
      } else renderProfilePanel();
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
    panel.appendChild(el('h3','org-workspaces-create-heading',tr('新建工作空间',"New space")));
    panel.appendChild(el('p','org-workspaces-create-note',tr('先设置空间名称、负责人和成员；负责人会自动加入成员。执行环境按任务需要申请。',"Set a space name, lead, and members. The lead joins automatically. Execution environments are requested as tasks need them.")));
    var nameField=el('div','org-workspaces-field'); var nameLabel=el('label','', tr('名称',"Name")); nameLabel.htmlFor='org-workspaces-create-name'; nameField.appendChild(nameLabel); var name=el('input'); name.id='org-workspaces-create-name'; name.name='name'; name.maxLength=120; name.required=true; name.placeholder=tr('例如：产品研发',"e.g. Product development"); name.value=createDraft.name; name.addEventListener('input',function(){createDraft.name=name.value;}); nameField.appendChild(name); panel.appendChild(nameField);
    var leaderField=el('div','org-workspaces-field'); var leaderLabel=el('label','',tr('负责人',"Lead")); leaderLabel.htmlFor='org-workspaces-create-leader'; leaderField.appendChild(leaderLabel);
    var leader=el('select'); leader.id='org-workspaces-create-leader'; leader.name='leaderBotId'; leader.required=true;
    model.bots.forEach(function(bot){var option=el('option','',bot.name);option.value=bot.id;option.textContent=bot.name+(bot.unsupportedReason?tr(' · 暂不可用'," · Unavailable"):'');leader.appendChild(option);});
    if (!createDraft.leaderBotId || !botById(createDraft.leaderBotId)) createDraft.leaderBotId=model.bots[0] ? model.bots[0].id : '';
    leader.value=createDraft.leaderBotId; leader.addEventListener('change',function(){createDraft.leaderBotId=leader.value;syncCreateMembers(panel);}); leaderField.appendChild(leader); panel.appendChild(leaderField);
    var membersField=el('fieldset','org-workspaces-field'); membersField.appendChild(el('legend','',tr('成员',"Member")));
    var memberList=el('div','org-workspaces-member-list');
    model.bots.forEach(function(bot){
      var label=el('label','org-workspaces-member-option'); var check=el('input'); check.type='checkbox';check.value=bot.id;check.dataset.createMember='true';check.checked=createDraft.memberBotIds.indexOf(bot.id)>=0 || bot.id===createDraft.leaderBotId;check.addEventListener('change',function(){createDraft.memberBotIds=checkedMembers(panel);}); label.append(check,el('span','',bot.name)); memberList.appendChild(label);
    });
    if (!model.bots.length) memberList.appendChild(el('p','org-workspaces-muted',tr('当前没有可加入的 Bot。',"No Bots are available to add.")));
    membersField.appendChild(memberList); panel.appendChild(membersField);
    panel.appendChild(el('p','org-workspaces-muted',tr('共享记忆和私有记忆在空间对话中按权限分别管理。',"Shared and private memory are managed separately by permissions in space conversations.")));
    var actions=el('div','org-workspaces-form-actions'); var cancel=button('org-workspaces-create-cancel','', tr('取消',"Cancel")); cancel.addEventListener('click',function(){ if(model.spaces.length){showCreate=false;renderMain();} }); var submit=button('org-workspaces-create-submit','org-workspaces-send',tr('创建空间',"Create space")); submit.type='submit';submit.disabled=!model.bots.length;actions.append(cancel,submit);panel.appendChild(actions);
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
    if (!name || !leader) { setStatus(tr('请填写空间名称并选择负责人。',"Enter a space name and choose a lead."),'error'); if(dom.createName && !name)dom.createName.focus(); return; }
    if (members.indexOf(leader)<0) members.push(leader);
    var ticket=lifeEpoch; var submit=dom.createPanel.querySelector('#org-workspaces-create-submit'); if(submit)submit.disabled=true;setStatus(tr('正在创建空间…',"Creating space…"));
    apiCall('orgWorkspaceCreate',{name:name,leaderBotId:leader,memberBotIds:members}).then(function(next){
      if(!open || ticket!==lifeEpoch)return;
      model=normalizeState(next);createDraft={name:'',leaderBotId:'',memberBotIds:[]};showCreate=false;ensureCurrent();renderSpaces();renderMain();setStatus(tr('空间已创建。',"Space created."),'ok');loadCurrentView(ticket);
    }).catch(function(error){setStatus(tr('创建失败：',"Creation failed: ")+safeText(error && error.message,error),'error');if(submit)submit.disabled=false;});
  }
  function profileCopy(value){
    try{return JSON.parse(JSON.stringify(value));}catch(_){return value;}
  }
  function profileId(value){
    var raw=idFor(value).trim().toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,48);
    return raw || ('role-' + uuid().replace(/[^A-Za-z0-9_-]/g,'').slice(0,24));
  }
  function profileRole(raw,index){
    raw=raw&&typeof raw==='object'?raw:{};
    return { id:profileId(raw.id || ('role-'+(index+1))), name:safeText(raw.name,tr('新角色',"New role")).slice(0,120), instructions:safeText(raw.instructions).slice(0,2000) };
  }
  function normalizeProfileEditor(value, spaceName){
    value=value&&typeof value==='object'?value:{};
    var profile=value.profile&&typeof value.profile==='object'?value.profile:value;
    var baseRevision=Number.isSafeInteger(value.revision)?value.revision:0;
    var roles=Array.isArray(profile.roles)?profile.roles.slice(0,20).map(profileRole):[];
    var seen=Object.create(null);
    roles=roles.filter(function(role){if(seen[role.id])return false;seen[role.id]=true;return true;});
    var budget=profile.budget&&typeof profile.budget==='object'?profile.budget:{};
    var compute=['cpu','gpu','auto'].indexOf(profile.compute)>=0?profile.compute:'cpu';
    var bindings=value.bindings&&typeof value.bindings==='object'?value.bindings:{};
    var cleanBindings={};
    roles.forEach(function(role){var bot=idFor(bindings[role.id]);if(bot)cleanBindings[role.id]=bot;});
    return {schema:'openbot.workspace-meta-profile/1',name:safeText(profile.name,spaceName||'Workspace Profile').slice(0,120),goal:safeText(profile.goal).slice(0,2000),instructions:safeText(profile.instructions).slice(0,8000),roles:roles,dataRequirements:safeText(profile.dataRequirements).slice(0,4000),compute:compute,budget:{maxRounds:Number.isSafeInteger(budget.maxRounds)?budget.maxRounds:8,maxParallel:Number.isSafeInteger(budget.maxParallel)?budget.maxParallel:1},validation:safeText(profile.validation).slice(0,4000),bindings:cleanBindings,baseRevision:baseRevision};
  }
  function profileTemplate(spaceName){
    return normalizeProfileEditor({profile:{schema:'openbot.workspace-meta-profile/1',name:(spaceName||tr('数据分析',"Data analysis"))+' · AutoResearch',goal:tr('通用表格与业务数据库分析，围绕业务问题完成可复核的深挖与结论。',"Analyze spreadsheets and business databases to produce verifiable findings for business questions."),instructions:tr('先核对数据质量、粒度和口径，再提出可复核的 SQL 或 Python 分析建议；明确区分事实、假设和待验证项。',"Check data quality, grain, and definitions first, then propose reproducible SQL or Python analysis. Distinguish facts, assumptions, and open questions."),roles:[{id:'research-lead',name:tr('研究负责人',"Research lead"),instructions:tr('拆解问题、安排分析顺序，并维护结论与待验证项。',"Break down questions, sequence the analysis, and maintain findings and open questions.")},{id:'data-analyst',name:tr('数据分析师',"Data analyst"),instructions:tr('检查表格或业务数据库，完成分组、趋势、异常和驱动因素分析。',"Inspect spreadsheets or business databases, then analyze segments, trends, anomalies, and drivers.")},{id:'evidence-reviewer',name:tr('证据审查',"Evidence reviewer"),instructions:tr('复核来源、口径、计算和不确定性，指出证据缺口。',"Review sources, definitions, calculations, and uncertainty. Identify gaps in evidence.")}],dataRequirements:tr('请说明数据来源、时间范围、字段含义、更新频率、脱敏约束和允许的查询方式。',"Specify data sources, date range, field definitions, refresh frequency, privacy constraints, and permitted query methods."),compute:'cpu',budget:{maxRounds:8,maxParallel:1},validation:tr('每个结论都要能追溯到数据、查询或计算；报告中区分事实、推断和未验证假设。',"Trace every finding to data, queries, or calculations. Separate facts, inferences, and untested assumptions in reports.")}},spaceName);
  }
  function profileDraftFor(spaceId){
    return profileDrafts[idFor(spaceId)] || (profileUi.record ? normalizeProfileEditor(profileUi.record,currentSpace()&&currentSpace().name) : null);
  }
  function portableProfile(draft){
    draft=draft||{};
    return {schema:'openbot.workspace-meta-profile/1',name:safeText(draft.name).slice(0,120),goal:safeText(draft.goal).slice(0,2000),instructions:safeText(draft.instructions).slice(0,8000),roles:Array.isArray(draft.roles)?draft.roles.map(function(role){return {id:profileId(role.id),name:safeText(role.name).slice(0,120),instructions:safeText(role.instructions).slice(0,2000)};}):[],dataRequirements:safeText(draft.dataRequirements).slice(0,4000),compute:['cpu','gpu','auto'].indexOf(draft.compute)>=0?draft.compute:'cpu',budget:{maxRounds:Math.max(1,Math.min(100,Number(draft.budget&&draft.budget.maxRounds)||1)),maxParallel:Math.max(1,Math.min(10,Number(draft.budget&&draft.budget.maxParallel)||1))},validation:safeText(draft.validation).slice(0,4000)};
  }
  function profileBindings(draft){
    var result={};
    Object.keys((draft&&draft.bindings)||{}).forEach(function(roleId){var botId=idFor(draft.bindings[roleId]);if(botId)result[roleId]=botId;});
    return result;
  }
  function profileBotOptions(select,space){
    if(!select||!space)return;
    select.replaceChildren();
    var none=el('option','',tr('暂不分配',"Unassigned"));none.value='';select.appendChild(none);
    space.memberBotIds.forEach(function(id){var bot=botForSpace(space,id);if(!bot)return;var option=el('option','',bot.name);option.value=id;if(bot.model)option.title=bot.name+' · '+bot.model;select.appendChild(option);});
  }
  function captureProfileForm(){
    if(!profileUi.open||profileUi.loading||!profileUi.draft||!dom.profilePanel||!dom.profilePanel.isConnected||dom.profilePanel.dataset.profileSpaceId!==profileUi.spaceId||!currentSpace()||currentSpace().id!==profileUi.spaceId)return;
    var form=dom.profilePanel;
    var draft=profileUi.draft;
    ['name','goal','instructions','dataRequirements','validation'].forEach(function(key){var node=form.querySelector('[data-profile-field="'+key+'"]');if(node)draft[key]=node.value;});
    var compute=form.querySelector('[data-profile-field="compute"]');if(compute)draft.compute=compute.value;
    var rounds=form.querySelector('[data-profile-field="maxRounds"]');if(rounds)draft.budget.maxRounds=Math.max(1,Math.min(100,Number(rounds.value)||1));
    var parallel=form.querySelector('[data-profile-field="maxParallel"]');if(parallel)draft.budget.maxParallel=Math.max(1,Math.min(10,Number(parallel.value)||1));
    Array.prototype.forEach.call(form.querySelectorAll('[data-profile-role]'),function(row){var id=row.dataset.profileRole;var role=draft.roles.filter(function(item){return item.id===id;})[0];if(!role)return;var name=row.querySelector('[data-role-field="name"]'),instructions=row.querySelector('[data-role-field="instructions"]'),bot=row.querySelector('[data-role-field="bot"]');if(name)role.name=name.value;if(instructions)role.instructions=instructions.value;if(bot)draft.bindings[id]=bot.value;});
  }
  function profileField(labelText,key,value,tagName,placeholder){
    var field=el('div','org-workspaces-field org-workspaces-profile-field');var label=el('label','',labelText);label.htmlFor='org-workspaces-profile-'+key;field.appendChild(label);var input=el(tagName||'input');input.id='org-workspaces-profile-'+key;input.dataset.profileField=key;if(placeholder)input.placeholder=placeholder;input.value=value||'';if(tagName==='textarea')input.rows=key==='goal'?3:key==='instructions'?5:3;field.appendChild(input);return field;
  }
  function renderProfilePanel(){
    var space=currentSpace(),draft=profileUi.draft;
    dom.main.replaceChildren();
    if(!space){profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;renderMain();return;}
    var panel=el('section','org-workspaces-profile-panel');panel.id='org-workspaces-profile-panel';panel.dataset.profileSpaceId=space.id;panel.setAttribute('aria-labelledby','org-workspaces-profile-title');
    var top=el('div','org-workspaces-profile-top');var heading=el('div','org-workspaces-profile-heading');heading.appendChild(el('h3','org-workspaces-profile-title','Workspace Profile'));heading.appendChild(el('p','org-workspaces-profile-subtitle',space.name+tr(' · 这个空间自己的目标、角色和验收标准'," · Goals, roles, and acceptance criteria for this space")));var actions=el('div','org-workspaces-profile-actions');
    var back=button('org-workspaces-profile-back','', tr('返回对话',"Back to chat"));back.addEventListener('click',closeProfileEditor);var template=button('org-workspaces-profile-template','', tr('数据分析模板',"Data analysis template"));template.title=tr('加载通用数据分析 AutoResearch 草稿',"Load a general data analysis AutoResearch draft");template.addEventListener('click',function(){captureProfileForm();var base=Number.isSafeInteger(draft.baseRevision)?draft.baseRevision:(profileUi.record&&Number.isSafeInteger(profileUi.record.revision)?profileUi.record.revision:0);profileUi.draft=profileTemplate(space.name);profileUi.draft.baseRevision=base;profileDrafts[space.id]=profileUi.draft;renderProfilePanel();setStatus(tr('模板已加载到草稿，保存后才会写入空间。',"Template loaded into the draft. Save to apply it to this space."),'ok');});
    var importButton=button('org-workspaces-profile-import','', tr('导入 JSON',"Import JSON"));importButton.addEventListener('click',importProfileDraft);var exportButton=button('org-workspaces-profile-export','', tr('导出已保存',"Export saved Profile"));exportButton.addEventListener('click',exportSavedProfile);actions.append(back,template,importButton,exportButton);top.append(heading,actions);panel.appendChild(top);
    var note=el('p','org-workspaces-profile-note',tr('仅保存空间配置；不会携带聊天、文件、密钥、运行历史或实际权限。GPU 与预算字段只是需求声明，当前聊天仍是一轮一 Bot，不会自动申请设备或启动并行调度。',"Only space configuration is saved. Chats, files, secrets, run history, and actual permissions are excluded. GPU and budget fields declare requirements only. Chat still uses one Bot per turn and does not request hardware or schedule parallel work automatically."));panel.appendChild(note);
    panel.appendChild(profileField(tr('名称',"Name"),'name',draft.name,'input',tr('例如：数据分析 AutoResearch',"e.g. Data analysis AutoResearch")));
    panel.appendChild(profileField(tr('目标',"Goal"),'goal',draft.goal,'textarea',tr('这个空间要解决什么问题？',"What should this space accomplish?")));
    panel.appendChild(profileField(tr('工作说明',"Working instructions"),'instructions',draft.instructions,'textarea',tr('先做什么，如何组织协作？',"What comes first, and how should members collaborate?")));
    var rolesSection=el('section','org-workspaces-profile-section');var rolesHead=el('div','org-workspaces-profile-section-head');rolesHead.appendChild(el('h4','', tr('角色与成员',"Roles and members")));var addRole=button('org-workspaces-profile-add-role','', tr('添加角色',"Add role"));addRole.disabled=draft.roles.length>=20;addRole.title=addRole.disabled?tr('已达到 20 个角色上限',"Maximum of 20 roles reached"):tr('添加一个空间角色',"Add a role to this space");addRole.addEventListener('click',function(){if(draft.roles.length>=20)return;captureProfileForm();var role=profileRole({id:'role-'+uuid().slice(0,8),name:tr('新角色',"New role"),instructions:''},draft.roles.length);draft.roles.push(role);draft.bindings[role.id]='';renderProfilePanel();});rolesHead.appendChild(addRole);rolesSection.appendChild(rolesHead);rolesSection.appendChild(el('p','org-workspaces-profile-help',tr('同一个 Bot 可在不同空间承担不同角色；成员选择只限于当前空间。',"A Bot can have different roles in different spaces. Choose only members of this space.")));
    var roleList=el('div','org-workspaces-profile-role-list');draft.roles.forEach(function(role,index){var row=el('article','org-workspaces-profile-role');row.dataset.profileRole=role.id;var rowHead=el('div','org-workspaces-profile-role-head');var roleTitle=el('strong','',role.name||tr('新角色',"New role"));rowHead.appendChild(roleTitle);var remove=button('','', tr('移除',"Remove"));remove.addEventListener('click',function(){captureProfileForm();draft.roles=draft.roles.filter(function(item){return item.id!==role.id;});delete draft.bindings[role.id];renderProfilePanel();});rowHead.appendChild(remove);row.appendChild(rowHead);
      var nameField=profileField(tr('角色名称',"Role name"),'role-name-'+role.id,role.name,'input',tr('例如：数据分析师',"e.g. Data analyst"));nameField.querySelector('input').dataset.roleField='name';row.appendChild(nameField);var instField=profileField(tr('角色说明',"Role description"),'role-instructions-'+role.id,role.instructions,'textarea',tr('这个角色负责什么？',"What is this role responsible for?"));instField.querySelector('textarea').dataset.roleField='instructions';row.appendChild(instField);var memberField=el('div','org-workspaces-field');var memberLabel=el('label','', tr('绑定空间成员',"Assign a space member"));var member=el('select');member.id='org-workspaces-profile-role-bot-'+role.id;member.dataset.roleField='bot';memberLabel.htmlFor=member.id;memberField.appendChild(memberLabel);profileBotOptions(member,space);member.value=draft.bindings[role.id]||'';member.addEventListener('change',function(){draft.bindings[role.id]=member.value;});memberField.appendChild(member);row.appendChild(memberField);roleList.appendChild(row);});rolesSection.appendChild(roleList);panel.appendChild(rolesSection);
    var advanced=el('details','org-workspaces-profile-advanced');advanced.open=true;advanced.appendChild(el('summary','', tr('数据、计算与预算声明',"Data, compute, and budget requirements")));var advancedBody=el('div','org-workspaces-profile-advanced-body');advancedBody.appendChild(profileField(tr('数据要求',"Data requirements"),'dataRequirements',draft.dataRequirements,'textarea',tr('来源、字段、时间范围、口径和脱敏约束',"Sources, fields, date range, definitions, and privacy constraints")));
    var computeField=el('div','org-workspaces-field');var computeLabel=el('label','', tr('计算需求',"Compute requirements"));computeLabel.htmlFor='org-workspaces-profile-compute';computeField.appendChild(computeLabel);var compute=el('select');compute.id='org-workspaces-profile-compute';compute.dataset.profileField='compute';[['cpu',tr('CPU / API（默认）',"CPU / API (default)")],['gpu',tr('GPU（仅需求声明）',"GPU (requirement only)")],['auto',tr('按任务需要',"As tasks require")]].forEach(function(item){var option=el('option','',item[1]);option.value=item[0];compute.appendChild(option);});compute.value=draft.compute;computeField.appendChild(compute);advancedBody.appendChild(computeField);
    var budget=el('div','org-workspaces-profile-budget');var rounds=profileField(tr('最多轮次（声明）',"Maximum rounds (declared)"),'maxRounds',draft.budget.maxRounds,'input','8');rounds.querySelector('input').type='number';rounds.querySelector('input').min='1';rounds.querySelector('input').max='100';var parallel=profileField(tr('并行上限（声明）',"Concurrency limit (declared)"),'maxParallel',draft.budget.maxParallel,'input','1');parallel.querySelector('input').type='number';parallel.querySelector('input').min='1';parallel.querySelector('input').max='10';budget.append(rounds,parallel);advancedBody.appendChild(budget);advancedBody.appendChild(profileField(tr('验收标准',"Acceptance criteria"),'validation',draft.validation,'textarea',tr('结论如何复核？如何区分事实、假设与待验证项？',"How can findings be verified? How should facts, assumptions, and open questions be distinguished?")));advanced.appendChild(advancedBody);panel.appendChild(advanced);
    var foot=el('div','org-workspaces-profile-footer');var revision=profileUi.record&&Number(profileUi.record.revision)>0?tr('已保存 v',"Saved v")+String(profileUi.record.revision):tr('尚未保存',"Not saved yet");foot.appendChild(el('span','org-workspaces-profile-revision',revision));var footerActions=el('div','org-workspaces-form-actions');if(profileUi.casConflict){var reload=button('org-workspaces-profile-reload','', tr('重新载入（放弃草稿）',"Reload (discard draft)"));reload.title=tr('读取最新版本并丢弃当前草稿',"Load the latest version and discard this draft");reload.addEventListener('click',reloadProfileBase);footerActions.appendChild(reload);}var cancel=button('org-workspaces-profile-cancel','', tr('取消',"Cancel"));cancel.addEventListener('click',closeProfileEditor);var save=button('org-workspaces-profile-save','org-workspaces-send',tr('保存 Profile',"Save Profile"));save.type='button';save.addEventListener('click',saveProfileDraft);footerActions.append(cancel,save);foot.appendChild(footerActions);panel.appendChild(foot);
    dom.main.appendChild(panel);dom.profilePanel=panel;
    if(profileUi.saving){Array.prototype.forEach.call(panel.querySelectorAll('input,textarea,select,button'),function(control){control.disabled=true;});}
  }
  function openProfileEditor(){
    var space=currentSpace();if(!space)return;rememberComposer();profileUi.open=true;profileUi.loading=true;profileUi.saving=false;profileUi.casConflict=false;profileUi.spaceId=space.id;profileUi.imported=null;profileUi.record=null;profileUi.draft=profileDrafts[space.id]||null;renderMain();var ticket=++profileTicket,life=lifeEpoch;setStatus(tr('正在读取空间 Profile…',"Loading space Profile…"));apiCall('orgWorkspaceProfile',{spaceId:space.id}).then(function(record){if(!open||life!==lifeEpoch||ticket!==profileTicket||!profileUi.open||profileUi.spaceId!==space.id)return;profileUi.record=record&&record.profile?record:record;var cached=profileDrafts[space.id]||null;var serverRevision=Number.isSafeInteger(record&&record.revision)?record.revision:0;var cachedRevision=Number.isSafeInteger(cached&&cached.baseRevision)?cached.baseRevision:0;profileUi.casConflict=!!cached&&cachedRevision!==serverRevision;profileUi.draft=cached||normalizeProfileEditor(record,space.name);if(!Number.isSafeInteger(profileUi.draft.baseRevision))profileUi.draft.baseRevision=cachedRevision;profileDrafts[space.id]=profileUi.draft;profileUi.loading=false;renderMain();setStatus(profileUi.casConflict?tr('Profile 已在其他地方更新；当前草稿已保留，请保存或重新载入。',"Profile was updated elsewhere. Your draft is preserved; save it or reload."):'');}).catch(function(error){if(!open||life!==lifeEpoch||ticket!==profileTicket)return;profileUi.loading=false;profileUi.draft=profileDrafts[space.id]||profileTemplate(space.name);if(!Number.isSafeInteger(profileUi.draft.baseRevision))profileUi.draft.baseRevision=0;profileDrafts[space.id]=profileUi.draft;renderMain();setStatus(tr('读取 Profile 失败：',"Failed to load Profile: ")+safeText(error&&error.message,error),'error');});
  }
  function closeProfileEditor(){captureProfileForm();if(profileUi.spaceId&&profileUi.draft)profileDrafts[profileUi.spaceId]=profileUi.draft;profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;profileUi.imported=null;profileTicket++;renderMain();setStatus('');}
  function saveProfileDraft(){
    var space=currentSpace();if(!space||!profileUi.draft||profileUi.saving)return;captureProfileForm();profileDrafts[space.id]=profileUi.draft;var expected=Number.isSafeInteger(profileUi.draft.baseRevision)?profileUi.draft.baseRevision:0,ticket=++profileTicket,life=lifeEpoch;profileUi.saving=true;setStatus(tr('正在保存空间 Profile…',"Saving space Profile…"));renderProfilePanel();apiCall('orgWorkspaceProfileSave',{spaceId:space.id,expectedRevision:expected,profile:portableProfile(profileUi.draft),bindings:profileBindings(profileUi.draft)}).then(function(record){if(!open||life!==lifeEpoch||ticket!==profileTicket||!profileUi.open)return;if(record&&record.profile)profileUi.record=record;else profileUi.record=record;profileUi.draft=normalizeProfileEditor(record,space.name);profileDrafts[space.id]=profileUi.draft;profileUi.saving=false;profileUi.casConflict=false;renderMain();setStatus(tr('Workspace Profile 已保存。',"Space Profile saved."),'ok');}).catch(function(error){if(!open||life!==lifeEpoch||ticket!==profileTicket)return;profileUi.saving=false;profileUi.casConflict=error&&error.code==='STALE_REVISION';renderProfilePanel();setStatus(profileUi.casConflict?tr('Profile 已被其他编辑更新；草稿已保留，请选择“重新载入（放弃草稿）”后再编辑。',"Profile was updated by another editor. Your draft is preserved. Choose “Reload (discard draft)” before editing again."):tr('保存失败：',"Save failed: ")+safeText(error&&error.message,error)+tr('；草稿已保留。',". Your draft is preserved."),'error');});
  }
  function reloadProfileBase(){
    var space=currentSpace();if(!space)return;
    if(typeof root.confirm==='function'&&!root.confirm(tr('重新载入最新 Profile？当前草稿会被放弃。',"Reload the latest Profile and discard this draft?")))return;
    var ticket=++profileTicket,life=lifeEpoch;profileUi.loading=true;profileUi.saving=false;setStatus(tr('正在重新载入最新 Profile…',"Reloading latest Profile…"));renderMain();
    apiCall('orgWorkspaceProfile',{spaceId:space.id}).then(function(record){if(!open||life!==lifeEpoch||ticket!==profileTicket||!profileUi.open||profileUi.spaceId!==space.id)return;profileUi.record=record;profileUi.draft=normalizeProfileEditor(record,space.name);profileDrafts[space.id]=profileUi.draft;profileUi.loading=false;profileUi.casConflict=false;renderMain();setStatus(tr('已载入最新 Profile。',"Latest Profile loaded."),'ok');}).catch(function(error){if(!open||life!==lifeEpoch||ticket!==profileTicket)return;profileUi.loading=false;renderMain();setStatus(tr('重新载入失败：',"Reload failed: ")+safeText(error&&error.message,error),'error');});
  }
  function applyImportedProfile(result){
    var space=currentSpace();if(!space||!result||!result.profile)return;captureProfileForm();var base=Number.isSafeInteger(profileUi.draft&&profileUi.draft.baseRevision)?profileUi.draft.baseRevision:(profileUi.record&&Number.isSafeInteger(profileUi.record.revision)?profileUi.record.revision:0);var imported=normalizeProfileEditor({profile:result.profile},space.name);imported.baseRevision=base;imported.bindings={};profileUi.draft=imported;profileDrafts[space.id]=imported;profileUi.imported=true;renderProfilePanel();setStatus(tr('已导入到草稿；请为当前成员重新分配角色并保存。',"Imported into the draft. Reassign roles to current members and save."),'ok');}
  function importProfileDraft(){
    var space=currentSpace();if(!space)return;captureProfileForm();var targetSpaceId=space.id,ticket=++profileTicket,life=lifeEpoch;setStatus(tr('正在选择 Profile 文件…',"Choosing a Profile file…"));apiCall('orgWorkspaceProfileImport',{spaceId:targetSpaceId}).then(function(result){if(!open||life!==lifeEpoch||ticket!==profileTicket||!profileUi.open||profileUi.spaceId!==targetSpaceId||!currentSpace()||currentSpace().id!==targetSpaceId)return;if(result&&result.canceled){setStatus(tr('已取消导入。',"Import canceled."));return;}applyImportedProfile(result);}).catch(function(error){if(open&&life===lifeEpoch&&ticket===profileTicket&&profileUi.spaceId===targetSpaceId)setStatus(tr('导入失败：',"Import failed: ")+safeText(error&&error.message,error),'error');});
  }
  function exportSavedProfile(){
    var space=currentSpace();if(!space)return;var ticket=lifeEpoch;setStatus(tr('正在导出已保存的 Profile…',"Exporting saved Profile…"));apiCall('orgWorkspaceProfileExport',{spaceId:space.id}).then(function(result){if(!open||ticket!==lifeEpoch)return;setStatus(result&&result.path?tr('已导出：',"Exported: ")+result.path:tr('Profile 已导出。',"Profile exported."),'ok');}).catch(function(error){if(open&&ticket===lifeEpoch)setStatus(tr('导出失败：',"Export failed: ")+safeText(error&&error.message,error),'error');});
  }
  function renderConversation(loading){
    var before=rememberComposer(),space=currentSpace(),bot=space&&botForSpace(space,current.botId),unsupported=activeUnsupported();
    dom.main.replaceChildren();
    if(!space){ renderCreatePanel(); return; }
    var head=el('header','org-workspaces-chat-head'); head.id='org-workspaces-chat-head';
    head.appendChild(avatarFor(bot || botById(space.leaderBotId),'list'));
    var heading=el('div','org-workspaces-chat-heading');heading.appendChild(el('span','org-workspaces-chat-name',space.name));heading.appendChild(el('span','org-workspaces-chat-meta',(bot?bot.name:tr('未选择 Bot',"No Bot selected"))+' · '+(current.mode==='private'?tr('私聊',"Direct chat"):tr('群聊',"Group chat"))+tr(' · 负责人 '," · Lead: ")+leaderName(space)));head.appendChild(heading);
    var controls=el('div','org-workspaces-controls');
    var selector=el('select');selector.id='org-workspaces-bot';selector.setAttribute('aria-label',tr('选择空间 Bot',"Choose a space Bot"));space.memberBotIds.forEach(function(id){var member=botForSpace(space,id);if(!member)return;var option=el('option','',member.name+(member.unsupportedReason?tr(' · 暂不可用'," · Unavailable"):''));option.value=id;if(member.model)option.title=member.name+' · '+member.model;selector.appendChild(option);});selector.value=current.botId;selector.addEventListener('change',function(){selectBot(selector.value);});controls.appendChild(selector);
    var modes=el('div','org-workspaces-mode');modes.setAttribute('role','group');modes.setAttribute('aria-label',tr('对话模式',"Chat mode"));['group','private'].forEach(function(mode){var label=mode==='group'?tr('群聊',"Group chat"):tr('私聊',"Direct chat");var modeButton=button('org-workspaces-mode-'+mode,'',label);modeButton.setAttribute('aria-pressed',String(current.mode===mode));modeButton.addEventListener('click',function(){selectMode(mode);});modes.appendChild(modeButton);});controls.appendChild(modes);head.appendChild(controls);dom.main.appendChild(head);
    var profileButton=button('org-workspaces-profile-open','org-workspaces-profile-open',tr('空间 Profile',"Space Profile"));profileButton.title=tr('编辑这个空间自己的目标、角色和验收标准',"Edit goals, roles, and acceptance criteria for this space");profileButton.addEventListener('click',openProfileEditor);controls.insertBefore(profileButton,selector);
    var unsupportedNode=el('p','org-workspaces-unsupported');unsupportedNode.id='org-workspaces-unsupported';unsupportedNode.hidden=!unsupported;unsupportedNode.textContent=unsupported?tr('该 Bot 当前不可用：',"This Bot is unavailable: ")+unsupported:'';dom.main.appendChild(unsupportedNode);
    var messages=el('div','org-workspaces-messages');messages.id='org-workspaces-messages';
    if(loading){messages.appendChild(el('p','org-workspaces-chat-empty',tr('正在读取这个范围的会话…',"Loading conversations for this scope…")));}
    else if(!pane || !pane.messages.length){messages.appendChild(el('p','org-workspaces-chat-empty',tr('这个空间还没有消息。可以从下方开始交办；群聊默认由负责人响应。',"No messages in this space yet. Send a task below; the lead responds to group chats by default.")));}
    else pane.messages.forEach(function(message){messages.appendChild(renderMessage(message));});
    dom.main.appendChild(messages);
    var running=activeRun();var progress=el('div','org-workspaces-progress');progress.id='org-workspaces-progress';var progressText='';
    if(running)progressText=(currentBot()?currentBot().name:tr('空间 Bot',"Space Bot"))+tr('正在处理这条空间消息 · '," is processing this space message · ")+statusLabel(running.status);else if(pane && pane.runs.length){var latest=pane.runs[pane.runs.length-1];if(latest && latest.status==='failed')progressText=tr('上次执行失败：',"Previous run failed: ")+(latest.error || tr('请查看错误后重试',"Review the error and retry"));else if(latest && latest.status==='cancelled')progressText=tr('上次执行已取消',"Previous run canceled");else if(latest && latest.status==='interrupted')progressText=tr('上次执行在中断后保留',"Previous run preserved after interruption");}
    if(progressText){progress.appendChild(el('span','org-workspaces-progress-dot'));progress.appendChild(el('span','',progressText));}else progress.hidden=true;dom.main.appendChild(progress);
    if(!loading && pane) renderMemory();
    var composer=el('div','org-workspaces-composer');composer.id='org-workspaces-composer';var textarea=el('textarea');textarea.id='org-workspaces-composer-input';textarea.rows=1;textarea.maxLength=8000;textarea.placeholder=unsupported?tr('该 Bot 暂不可用',"This Bot is unavailable"):tr('在这个空间里说点什么…',"Message this space…");textarea.value=drafts[conversationKey()] || '';textarea.disabled=!!unsupported || !bridge || loading;textarea.addEventListener('input',function(){drafts[conversationKey()]=textarea.value;updateComposerControls();});textarea.addEventListener('compositionstart',function(){composing=true;});textarea.addEventListener('compositionend',function(){composing=false;if(refreshQueued){refreshQueued=false;loadState();}});textarea.addEventListener('keydown',function(event){if(event.isComposing || event.keyCode===229)return;if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();sendMessage();}});composer.appendChild(textarea);
    var send=button('org-workspaces-send','org-workspaces-send',tr('发送',"Send"));send.addEventListener('click',sendMessage);composer.appendChild(send);
    var stop=button('org-workspaces-stop','org-workspaces-stop',tr('停止',"Stop"));stop.addEventListener('click',stopRun);composer.appendChild(stop);dom.main.appendChild(composer);dom.composer=textarea;dom.send=send;dom.stop=stop;dom.composerKey=conversationKey();updateComposerControls();
    if(before && before.key===conversationKey() && before.selection && before.selection.focused){setTimeout(function(){if(!dom.composer)return;dom.composer.focus({preventScroll:true});try{dom.composer.setSelectionRange(before.selection.start,before.selection.end);}catch(_){ }},0);}
    if(messages.scrollHeight>messages.clientHeight)messages.scrollTop=messages.scrollHeight;
  }
  function renderMessage(message){
    var role=message.role==='user'?'user':'assistant', wrap=el('article','org-workspaces-message');wrap.dataset.role=role;
    var speaker=message.speakerBotId ? botForSpace(currentSpace(),message.speakerBotId) : null;
    if(role==='user'){
      var userAvatar=el('span','org-workspaces-avatar');userAvatar.textContent=tr('你',"You");userAvatar.style.background='var(--accent,#5b8cff)';userAvatar.setAttribute('aria-hidden','true');wrap.appendChild(userAvatar);
    }else if(speaker)wrap.appendChild(avatarFor(speaker,'mini'));
    var content=el('div','org-workspaces-message-wrap');var metaLabel=role==='user'?tr('你',"You"):speaker?speaker.name:tr('空间 Bot',"Space Bot");var meta=el('div','org-workspaces-message-meta',metaLabel+(formatTime(message.at)?' · '+formatTime(message.at):''));var bubble=el('div','org-workspaces-message-bubble',message.text);content.append(meta,bubble);wrap.appendChild(content);return wrap;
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
    var summary=el('summary','', tr('记忆 · 当前对话可用',"Memory · Available to this conversation"));details.appendChild(summary);var body=el('div','org-workspaces-memory-body');
    var toolbar=el('div','org-workspaces-memory-toolbar');toolbar.appendChild(el('span','org-workspaces-muted',tr('仅显示当前 Bot 在此空间和私聊范围可读取的条目。',"Only entries this Bot can read within this space and direct chat are shown.")));var add=button('org-workspaces-memory-add','', tr('新增记忆',"Add memory"));add.addEventListener('click',function(){memoryUi.editor={type:'new'};renderConversation(false);openMemoryDetails();});toolbar.appendChild(add);body.appendChild(toolbar);
    var list=el('div','org-workspaces-memory-list');var records=memoryRecords();if(!records.length)list.appendChild(el('p','org-workspaces-muted',tr('当前没有可用记忆。',"No memory available.")));records.forEach(function(item){list.appendChild(renderMemoryItem(item));});body.appendChild(list);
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
      var edit=button('','', tr('编辑',"Edit"));edit.dataset.memoryAction='edit';edit.dataset.memoryId=idFor(item.id);edit.addEventListener('click',function(){memoryUi.editor={type:'edit',id:item.id,text:item.text,version:item.version};memoryUi.access=null;renderConversation(false);openMemoryDetails();});actions.appendChild(edit);
      if(item.kind==='space'||item.kind==='shared'){var access=button('','', tr('共享',"Share"));access.dataset.memoryAction='access';access.dataset.memoryId=idFor(item.id);access.addEventListener('click',function(){memoryUi.access={id:item.id,version:item.version,kind:item.kind,readerBotIds:Array.isArray(item.readerBotIds)?item.readerBotIds.slice():[],writerBotIds:Array.isArray(item.writerBotIds)?item.writerBotIds.slice():[],allowedOrgSpaceIds:Array.isArray(item.allowedOrgSpaceIds)?item.allowedOrgSpaceIds.slice():null};memoryUi.editor=null;renderConversation(false);openMemoryDetails();});actions.appendChild(access);}
      var remove=button('','', tr('删除',"Delete"));remove.dataset.memoryAction='remove';remove.dataset.memoryId=idFor(item.id);remove.addEventListener('click',function(){removeMemory(item);});actions.appendChild(remove);
    }else actions.appendChild(el('span','org-workspaces-muted',tr('只读',"Read only")));
    row.appendChild(actions);return row;
  }
  function renderMemoryEditor(editor){
    var form=el('form','org-workspaces-memory-editor');form.id='org-workspaces-memory-editor';form.addEventListener('submit',function(event){event.preventDefault();saveMemoryEditor(editor);});
    var textLabel=el('label','org-workspaces-muted',tr('内容',"Content"));textLabel.htmlFor='org-workspaces-memory-text-input';form.appendChild(textLabel);var text=el('textarea');text.id='org-workspaces-memory-text-input';text.maxLength=8000;text.required=true;text.placeholder=tr('写下这条记忆…',"Write a memory…");text.value=editor.text || '';text.addEventListener('input',function(){editor.text=text.value;});form.appendChild(text);
    if(editor.type==='new'){
      var field=el('div','org-workspaces-field');var kindLabel=el('label','',tr('范围',"Scope"));kindLabel.htmlFor='org-workspaces-memory-kind';field.appendChild(kindLabel);var kind=el('select');kind.id='org-workspaces-memory-kind';[['bot',tr('Bot 私有',"Private to Bot")],['bot-space',tr('Bot × 空间',"Bot × Space")],['space',tr('空间共享',"Shared in space")],['shared',tr('指定 Bot 共享',"Shared with selected Bots")]].forEach(function(item){var option=el('option','',item[1]);option.value=item[0];kind.appendChild(option);});kind.value=editor.kind || 'bot-space';kind.addEventListener('change',function(){editor.kind=kind.value;renderMemoryEditorReaders(form,editor);});field.appendChild(kind);form.appendChild(field);renderMemoryEditorReaders(form,editor);
    }
    var actions=el('div','org-workspaces-memory-editor-actions');var cancel=button('','', tr('取消',"Cancel"));cancel.addEventListener('click',function(){memoryUi.editor=null;renderConversation(false);openMemoryDetails();});var save=button('','primary',editor.type==='new'?tr('新增',"Add"):tr('保存',"Save"));save.type='submit';actions.append(cancel,save);form.appendChild(actions);return form;
  }
  function renderMemoryEditorReaders(form,editor){
    var old=form.querySelector('.org-workspaces-memory-readers');if(old)old.remove();if(editor.kind!=='shared')return;var space=currentSpace(),memberIds=space?space.memberBotIds:[];if(!Array.isArray(editor.readerBotIds))editor.readerBotIds=memberIds.slice();var block=el('div','org-workspaces-field org-workspaces-memory-readers');block.appendChild(el('span','', tr('可读取的 Bot（需明确选择）',"Bots with read access (select explicitly)")));var access=el('div','org-workspaces-access');memberIds.forEach(function(id){var bot=botForSpace(space,id);if(!bot)return;var label=el('label');var check=el('input');check.type='checkbox';check.value=id;check.dataset.memoryReader='true';check.checked=editor.readerBotIds.indexOf(id)>=0;check.addEventListener('change',function(){editor.readerBotIds=Array.prototype.map.call(form.querySelectorAll('input[data-memory-reader]:checked'),function(input){return input.value;});});label.append(check,el('span','',bot.name));access.appendChild(label);});block.appendChild(access);form.insertBefore(block,form.querySelector('.org-workspaces-memory-editor-actions'));}
  function saveMemoryEditor(editor){
    var form=dom.main.querySelector('#org-workspaces-memory-editor');if(!form)return;var text=form.querySelector('textarea').value.trim();if(!text){setStatus(tr('记忆内容不能为空。',"Memory content cannot be empty."),'error');return;}var command;
    if(editor.type==='edit')command={type:'revise',id:editor.id,text:text,expectedVersion:editor.version};
    else {var kind=(form.querySelector('#org-workspaces-memory-kind')||{}).value || 'bot-space',space=currentSpace(),owner=current.botId,readers=kind==='shared'?(editor.readerBotIds||[]):kind==='space'?(space?space.memberBotIds.slice():[]):[owner],writers=kind==='space'?(space?[space.leaderBotId]:[owner]):[owner];if(kind==='shared'&&!readers.length){setStatus(tr('共享记忆需要至少选择一个读取 Bot。',"Choose at least one Bot with read access for shared memory."),'error');return;}if(writers.some(function(id){return readers.indexOf(id)<0;}))writers=writers.filter(function(id){return readers.indexOf(id)>=0;});command={type:'remember',record:{id:'memory_'+uuid().replace(/[^A-Za-z0-9_-]/g,'').slice(0,60),kind:kind,ownerBotId:owner,orgSpaceId:(kind==='bot-space'||kind==='space')?(space&&space.id):null,text:text,readerBotIds:readers,writerBotIds:writers,allowedOrgSpaceIds:kind==='shared'?(space?[space.id]:[]):null,sourceRefs:[]}};}
    runMemoryCommand(command);
  }
  function renderMemoryAccess(access){
    var item=memoryRecords().filter(function(record){return record.id===access.id;})[0];if(!item)return el('div');var form=el('form','org-workspaces-memory-editor');form.id='org-workspaces-memory-access';form.addEventListener('submit',function(event){event.preventDefault();saveMemoryAccess(access,form);});form.appendChild(el('div','org-workspaces-muted',tr('共享权限 · ',"Sharing permissions · ")+memoryKindLabel(item.kind)));var readerBlock=el('div','org-workspaces-field');readerBlock.appendChild(el('span','', tr('可读取的 Bot',"Bots with read access")));var readers=el('div','org-workspaces-access');var space=currentSpace();(space?space.memberBotIds:model.bots.map(function(bot){return bot.id;})).forEach(function(id){var bot=botForSpace(space,id);if(!bot)return;var label=el('label');var check=el('input');check.type='checkbox';check.value=id;check.dataset.accessReader='true';check.checked=access.readerBotIds.indexOf(id)>=0;check.addEventListener('change',function(){access.readerBotIds=Array.prototype.map.call(form.querySelectorAll('input[data-access-reader]:checked'),function(input){return input.value;});});label.append(check,el('span','',bot.name));readers.appendChild(label);});readerBlock.appendChild(readers);form.appendChild(readerBlock);var writerBlock=el('div','org-workspaces-field');writerBlock.appendChild(el('span','', tr('可修改的 Bot',"Bots with write access")));var writers=el('div','org-workspaces-access');(space?space.memberBotIds:[]).forEach(function(id){var bot=botForSpace(space,id);if(!bot)return;var label=el('label');var check=el('input');check.type='checkbox';check.value=id;check.dataset.accessWriter='true';check.checked=access.writerBotIds.indexOf(id)>=0;check.addEventListener('change',function(){access.writerBotIds=Array.prototype.map.call(form.querySelectorAll('input[data-access-writer]:checked'),function(input){return input.value;});});label.append(check,el('span','',bot.name));writers.appendChild(label);});writerBlock.appendChild(writers);form.appendChild(writerBlock);var actions=el('div','org-workspaces-memory-editor-actions');var cancel=button('','', tr('取消',"Cancel"));cancel.addEventListener('click',function(){memoryUi.access=null;renderConversation(false);openMemoryDetails();});var save=button('','primary',tr('保存权限',"Save permissions"));save.type='submit';actions.append(cancel,save);form.appendChild(actions);return form;
  }
  function saveMemoryAccess(access,form){
    var readers=Array.prototype.map.call(form.querySelectorAll('input[data-access-reader]:checked'),function(input){return input.value;}),writers=Array.prototype.map.call(form.querySelectorAll('input[data-access-writer]:checked'),function(input){return input.value;});if(writers.some(function(id){return readers.indexOf(id)<0;})){setStatus(tr('可修改的 Bot 必须同时拥有读取权限。',"Bots with write access must also have read access."),'error');return;}runMemoryCommand({type:'set-access',id:access.id,readerBotIds:readers,writerBotIds:writers,allowedOrgSpaceIds:access.kind==='shared'?(currentSpace()?[currentSpace().id]:[]):null,expectedVersion:access.version});}
  function removeMemory(item){
    if (typeof root.confirm==='function' && !root.confirm(tr('删除这条记忆？删除后会保留版本墓碑，不能恢复正文。',"Delete this memory? A version tombstone is retained; the content cannot be restored."))) return;
    runMemoryCommand({type:'remove',id:item.id,expectedVersion:item.version});
  }
  function runMemoryCommand(command){
    var ticket=lifeEpoch;setStatus(tr('正在更新记忆…',"Updating memory…"));
    apiCall('orgWorkspaceMemory',{spaceId:current.spaceId,botId:current.botId,command:command}).then(function(){
      if(!open||ticket!==lifeEpoch)return;memoryUi.editor=null;memoryUi.access=null;setStatus(tr('记忆已更新。',"Memory updated."),'ok');return loadCurrentView(ticket);
    }).catch(function(error){setStatus(tr('记忆更新失败：',"Memory update failed: ")+safeText(error && error.message,error),'error');});
  }
  function selectSpace(id){
    var space=spaceById(id);if(!space)return;rememberComposer();captureProfileForm();if(profileUi.open&&profileUi.spaceId&&profileUi.draft)profileDrafts[profileUi.spaceId]=profileUi.draft;profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;profileTicket++;view='chat';syncViewSwitch();current={spaceId:space.id,botId:space.leaderBotId,mode:'group'};pane=null;showCreate=false;viewEpoch++;renderSpaces();renderMain();notifySelection();loadCurrentView(lifeEpoch);
  }
  function clearSelection(){
    // An empty or invalid persisted space must clear the old pane before the
    // host can render again. Keep its draft keyed to the old conversation,
    // but make every send/stop path fail closed against that old scope.
    rememberComposer();if(profileUi.open){captureProfileForm();if(profileUi.spaceId&&profileUi.draft)profileDrafts[profileUi.spaceId]=profileUi.draft;profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;profileTicket++;}view='chat';syncViewSwitch();current={spaceId:'',botId:'',mode:'group'};pane=null;showCreate=false;viewEpoch++;renderSpaces();renderMain();notifySelection();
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
    var viewTicket=++viewEpoch,key=conversationKey();setStatus(tr('正在读取会话…',"Loading conversation…"));
    return apiCall('orgWorkspaceView',{spaceId:current.spaceId,botId:current.botId,mode:current.mode}).then(function(value){
      if(!open||ticket!==lifeEpoch||viewTicket!==viewEpoch)return value;
      pane=normalizeView(value);if(pane.spaceId)current.spaceId=pane.spaceId;if(pane.botId)current.botId=pane.botId;current.mode=pane.mode;
      var run=pane.runs.filter(function(item){return item.status==='running';}).slice(-1)[0];if(run)activeRuns[key]=run.runId;else delete activeRuns[key];setStatus('');renderSpaces();if(view==='chat'){if(profileUi.open){captureProfileForm();renderMain();}else renderConversation(false);}else renderMain();return value;
    }).catch(function(error){if(!open||ticket!==lifeEpoch||viewTicket!==viewEpoch)return;pane=null;setStatus(tr('读取会话失败：',"Failed to load conversation: ")+safeText(error && error.message,error),'error');if(view==='chat'){if(profileUi.open){captureProfileForm();renderMain();}else renderConversation(false);}else renderMain();});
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
    setStatus(tr('正在读取 Bot 数据…',"Loading Bot data…"));
    if(dashboardController&&typeof dashboardController.update==='function') dashboardController.update(dashboardSnapshot);
    return apiCall('botDashboardSnapshot',query).then(function(value){
      if(!open||ticket!==lifeEpoch||view!=='dashboard'||requestEpoch!==dashboardEpoch)return value;
      dashboardSnapshot=value&&typeof value==='object'?value:{ok:false,message:tr('Bot 数据返回无效。',"Invalid Bot data returned.")};
      if(dashboardController&&typeof dashboardController.update==='function') dashboardController.update(dashboardSnapshot); else renderMain();
      setStatus('');
      return value;
    }).catch(function(error){
      if(!open||ticket!==lifeEpoch||view!=='dashboard'||requestEpoch!==dashboardEpoch)return;
      dashboardSnapshot={ok:false,code:error&&error.code,message:safeText(error&&error.message,error)||tr('读取 Bot 数据失败。',"Failed to load Bot data.")};
      if(dashboardController&&typeof dashboardController.update==='function') dashboardController.update(dashboardSnapshot); else renderMain();
      setStatus(tr('读取 Bot 数据失败：',"Failed to load Bot data: ")+safeText(error&&error.message,error),'error');
    });
  }
  function loadState(){
    if(!open)return Promise.resolve();var ticket=lifeEpoch,stateTicket=++stateEpoch,hadSpaces=model.spaces.length>0,requestedSpaceId=current.spaceId;stateBusy=true;setStatus(tr('正在读取工作空间…',"Loading spaces…"));
    return apiCall('orgWorkspaceState').then(function(value){
      if(!open||ticket!==lifeEpoch||stateTicket!==stateEpoch)return value;model=normalizeState(value);
      if(inlineMounted && inlineSelectionRequired) current.spaceId=requestedSpaceId || '';
      ensureCurrent();stateBusy=false;renderSpaces();
      if(typeof onStateChange==='function'){try{onStateChange(model);}catch(_){ }}
      // A persisted space can disappear while its mode remains selected. The
      // inline host must stay on its explicit empty state; the modal's create
      // form is only appropriate when the user deliberately manages spaces.
      if(inlineMounted && inlineSelectionRequired && !currentSpace()){
        showCreate=false;renderMain();setStatus(model.spaces.length?tr('请选择一个空间。',"Choose a space."):tr('当前没有可用空间。',"No spaces available."));return value;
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
      if(profileUi.open){captureProfileForm();renderMain();setStatus('');return value;}
      if(!model.spaces.length && view==='chart'){showCreate=false;renderMain();setStatus('');}
      else if(!model.spaces.length){showCreate=true;renderMain();setStatus(tr('先创建一个空间，再开始群聊。',"Create a space to start a group chat."));}
      else if(showCreate && !hadSpaces){showCreate=false;if(view==='chart')renderMain();else {renderConversation(true);loadCurrentView(ticket);}}
      else if(showCreate)renderMain();
      else if(view==='chart')renderMain();
      else {renderConversation(true);loadCurrentView(ticket);}
      return value;
    }).catch(function(error){if(!open||ticket!==lifeEpoch||stateTicket!==stateEpoch)return;stateBusy=false;var message=tr('读取工作空间失败：',"Failed to load spaces: ")+safeText(error && error.message,error);model={revision:0,bots:[],spaces:[],instances:[],error:message};pane=null;renderSpaces();if(profileUi.open){captureProfileForm();renderMain();setStatus(message,'error');}else if(view==='chart'){showCreate=false;destroyChart();renderMain();setStatus(message,'error');}else{showCreate=true;renderMain();setStatus(message,'error');}});
  }
  function sendMessage(){
    if(!dom.composer||!current.spaceId||activeUnsupported()||sendBusy[conversationKey()]||activeRun())return;var text=dom.composer.value.trim();if(!text)return;var key=conversationKey(),ticket=lifeEpoch,requestId=uuid(),selection={spaceId:current.spaceId,botId:current.botId,mode:current.mode};drafts[key]='';dom.composer.value='';sendBusy[key]=true;updateComposerControls();setStatus(tr('已提交，等待空间 Bot 响应…',"Submitted. Waiting for the space Bot…"));
    apiCall('orgWorkspaceSend',{spaceId:selection.spaceId,botId:selection.botId,mode:selection.mode,text:text,requestId:requestId}).then(function(result){if(result&&result.runId)activeRuns[key]=idFor(result.runId);if(result&&result.duplicate)setStatus(tr('已恢复这条请求的执行状态。',"Run status restored for this request."));if(open&&ticket===lifeEpoch&&conversationKey()===key)return loadCurrentView(ticket);return result;}).catch(function(error){
      // Do not replace a draft typed after the request, and do not put text
      // into a different pane. A failed request is still kept for a return to
      // its original pane, but only the empty same-pane composer is restored.
      if (drafts[key] === '') drafts[key]=text;
      if(open&&ticket===lifeEpoch&&conversationKey()===key&&dom.composer&&dom.composerKey===key&&!dom.composer.value){dom.composer.value=text;drafts[key]=text;updateComposerControls();}
      setStatus(tr('发送失败：',"Send failed: ")+safeText(error && error.message,error),'error');
    }).then(function(){sendBusy[key]=false;updateComposerControls();});
  }
  function stopRun(){
    var key=conversationKey(),run=activeRun();if(!run)return;var ticket=lifeEpoch;dom.stop.disabled=true;setStatus(tr('正在停止…',"Stopping…"));apiCall('orgWorkspaceStop',{runId:run.runId}).then(function(){delete activeRuns[key];setStatus(tr('已请求停止这条执行。',"Stop requested for this run."),'ok');return loadCurrentView(ticket);}).catch(function(error){setStatus(tr('停止失败：',"Stop failed: ")+safeText(error && error.message,error),'error');}).then(updateComposerControls);
  }
  function createInlineSurface(host){
    inlineRoot=el('div','org-workspaces-inline'); inlineRoot.id='org-workspaces-inline';
    var bar=el('div','org-workspaces-inline-bar');
    var copy=el('div','org-workspaces-inline-copy');
    copy.appendChild(el('span','org-workspaces-inline-kicker',tr('空间模式',"Space mode")));
    copy.appendChild(el('span','org-workspaces-inline-count',tr('请选择一个空间',"Choose a space")));
    var select=el('select'); select.id='org-workspaces-inline-space'; select.setAttribute('aria-label',tr('选择空间',"Choose space"));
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
    if(profileUi.open){captureProfileForm();if(profileUi.spaceId&&profileUi.draft)profileDrafts[profileUi.spaceId]=profileUi.draft;profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;profileTicket++;}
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
    if(!open)return;if(profileUi.open){captureProfileForm();if(profileUi.spaceId&&profileUi.draft)profileDrafts[profileUi.spaceId]=profileUi.draft;profileUi.open=false;profileUi.loading=false;profileUi.saving=false;profileUi.casConflict=false;profileTicket++;}rememberComposer();open=false;lifeEpoch++;viewEpoch++;stateEpoch++;dashboardEpoch++;destroyChart();destroyDashboard();dashboardSnapshot=null;dashboardQuery=null;dom.overlay.hidden=true;dom.overlay.setAttribute('aria-hidden','true');setStatus('');var entry=document.getElementById('org-workspaces-open');var target=(focusBefore&&focusBefore.isConnected?focusBefore:null)||(entry&&entry.isConnected?entry:null);if(target&&typeof target.focus==='function')target.focus();focusBefore=null;
    if(inlineResume){var resume=inlineResume;inlineResume=null;mountInline(resume);}
  }
  function handleChanged(){
    if(!open)return;if(composing){refreshQueued=true;return;}if(profileUi.open)captureProfileForm();rememberComposer();if(view==='dashboard'){loadDashboardSnapshot(lifeEpoch);return;}loadState();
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
