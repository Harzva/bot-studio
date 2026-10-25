(function(root){
  'use strict';

  var current=null, sequence=0;
  var FALLBACK_AVATARS=['orbit','sprout','pebble','wink','luma','nook','peek'];

  function tr(zh,en){return root.OpenBotI18n&&typeof root.OpenBotI18n.t==='function'?root.OpenBotI18n.t(zh,en):zh;}
  function node(tag,className,content){
    var el=root.document.createElement(tag);
    if(className)el.className=className;
    if(content!==undefined&&content!==null)el.textContent=String(content);
    return el;
  }
  function valueText(value,fallback){
    if(value===undefined||value===null||value==='')return fallback||'';
    if(typeof value==='object')return String(value.message||value.reason||value.name||'');
    return String(value);
  }
  function array(value){return Array.isArray(value)?value:[];}
  function countLabel(value,zh,en){
    if(value===undefined||value===null||value==='')return tr('未知','Unknown');
    return Number.isFinite(Number(value))?String(Number(value))+tr(zh,en):tr('未知','Unknown');
  }
  function makeButton(label,className,action){
    var button=node('button',className||'',label);button.type='button';
    if(typeof action==='function')button.addEventListener('click',action);
    return button;
  }
  function appendTextList(parent,items,className){
    var rows=array(items).map(function(item){return valueText(item,'');}).filter(Boolean);
    if(!rows.length)return;
    var list=node('ul',className||'ob-wp-list');
    rows.forEach(function(text){list.appendChild(node('li','',text));});
    parent.appendChild(list);
  }
  function cloneDraft(source){
    var draft=source&&typeof source==='object'?source:{};
    return {
      name:String(draft.name||''),
      leaderRoleId:String(draft.leaderRoleId||''),
      bots:array(draft.bots).map(function(sourceBot,index){
        var bot=sourceBot&&typeof sourceBot==='object'?sourceBot:{};
        var roleId=String(bot.roleId||('role-'+(index+1)));
        var avatar=String(bot.avatar||'');
        if(!avatar&&root.OpenBotAvatars&&root.OpenBotAvatars.defaultForId)avatar=root.OpenBotAvatars.defaultForId(roleId);
        if(!avatar)avatar=FALLBACK_AVATARS[index%FALLBACK_AVATARS.length];
        return {
          roleId:roleId,
          name:String(bot.name||''),
          persona:String(bot.persona||''),
          avatar:avatar,
          color:String(bot.color||''),
          executorId:String(bot.executorId||'dsh'),
          model:String(bot.model||''),
          selected:bot.selected!==false,
          requirements:array(bot.requirements).slice(),
          reason:String(bot.reason||'')
        };
      })
    };
  }
  function avatarIds(){
    var ids=root.OpenBotAvatars&&Array.isArray(root.OpenBotAvatars.ids)?root.OpenBotAvatars.ids:FALLBACK_AVATARS;
    return ids.map(String);
  }
  function avatarLabel(id){
    return root.OpenBotAvatars&&typeof root.OpenBotAvatars.label==='function'?root.OpenBotAvatars.label(id):String(id);
  }
  function executorLabel(id){
    if(id==='pi')return 'Pi Agent Core';
    if(id==='agent:codex')return 'Codex CLI';
    if(id==='dsh')return 'DSH';
    return String(id||tr('未选择 Harness','No harness selected'));
  }
  function setAvatarPreview(holder,id,color){
    holder.replaceChildren();
    if(root.OpenBotAvatars&&typeof root.OpenBotAvatars.markup==='function'){
      holder.innerHTML=root.OpenBotAvatars.markup(id,color,{size:'header'});
      return;
    }
    holder.appendChild(node('span','ob-wp-avatar-fallback',avatarLabel(id).slice(0,1)));
  }
  function setStatus(session,message,tone){
    session.status.textContent=message||'';
    session.status.hidden=!message;
    session.status.dataset.tone=tone||'info';
  }
  function setActions(session,buttons){
    session.actions.replaceChildren();
    buttons.forEach(function(button){session.actions.appendChild(button);});
  }
  function makeSession(titleText,descriptionText){
    if(current&&current.dialog.open)current.close(false);
    var doc=root.document,opener=doc.activeElement,dialog=node('dialog','ob-wp-dialog');
    var id='ob-wp-'+(++sequence),titleId=id+'-title',descriptionId=id+'-description';
    var header=node('header','ob-wp-header');
    var title=node('h2','',titleText);title.id=titleId;
    var closeButton=makeButton(tr('关闭','Close'),'ob-wp-close',function(){dialog.close();});
    closeButton.setAttribute('aria-label',tr('关闭','Close'));
    header.append(title,closeButton);
    var description=node('p','ob-wp-dialog-description',descriptionText);description.id=descriptionId;
    var body=node('div','ob-wp-body');
    var footer=node('footer','ob-wp-footer'),status=node('p','ob-wp-message');
    status.setAttribute('role','status');status.setAttribute('aria-live','polite');status.hidden=true;
    var actions=node('div','ob-wp-actions');footer.append(status,actions);
    dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-labelledby',titleId);dialog.setAttribute('aria-describedby',descriptionId);
    dialog.append(header,description,body,footer);doc.body.appendChild(dialog);
    var session={dialog:dialog,title:title,description:description,body:body,footer:footer,status:status,actions:actions,opener:opener,restoreFocus:true,close:function(restore){
      session.restoreFocus=restore!==false;
      if(dialog.open)dialog.close();else finish();
    }};
    function finish(){
      if(current===session)current=null;
      dialog.remove();
      if(session.restoreFocus&&opener&&opener.isConnected&&typeof opener.focus==='function')opener.focus();
    }
    dialog.addEventListener('close',finish,{once:true});
    dialog.addEventListener('cancel',function(){session.restoreFocus=true;});
    current=session;
    if(typeof dialog.showModal==='function')dialog.showModal();else dialog.setAttribute('open','');
    closeButton.focus();
    return session;
  }
  function callCallback(callback,arg){
    if(typeof callback!=='function')return;
    try{var result=callback(arg);if(result&&typeof result.catch==='function')result.catch(function(){});}catch(_error){}
  }
  function openSettings(session,callback,payload){
    session.close(false);
    callCallback(callback,payload);
  }
  function displayStatus(status){
    var known={applied:tr('已应用','Applied'),pending:tr('等待处理','Pending'),queued:tr('已排队','Queued'),resetting:tr('重置处理中','Resetting'),failed:tr('失败','Failed'),initializing:tr('初始化未完成','Setup incomplete'),reset:tr('重置已完成','Reset complete'),cancelled:tr('已取消','Cancelled')};
    var key=String(status||'');
    return known[key]||key||tr('未知','Unknown');
  }
  function pushCallout(parent,title,body,tone){
    var section=node('section','ob-wp-callout'+(tone?' is-'+tone:''));
    if(title)section.appendChild(node('h3','',title));
    if(body)section.appendChild(node('p','',body));
    parent.appendChild(section);return section;
  }
  function appendBotSettings(parent,batch,session,onOpenSettings,expanded){
    if(typeof onOpenSettings!=='function')return;
    var bots=array(batch&&batch.draft&&batch.draft.bots).filter(function(bot){return bot&&bot.selected!==false;});
    var botIds=array(batch&&batch.botIds);
    if(!bots.length&&botIds.length)bots=botIds.map(function(id){return {roleId:id,name:id,selected:true};});
    if(!bots.length)return;
    var details=node('details','ob-wp-bot-settings');details.open=!!expanded;
    details.appendChild(node('summary','',tr('BOT 设置','BOT settings')+' · '+bots.length));
    var list=node('div','ob-wp-bot-links');
    bots.forEach(function(bot,index){
      var label=bot.name||bot.roleId||botIds[index]||tr('未命名 BOT','Unnamed BOT');
      var button=makeButton('', 'ob-wp-bot-link',function(){
        var botId=botIds[index]||bot.roleId;
        openSettings(session,onOpenSettings,{botId:botId,batch:batch,roleId:bot.roleId,bot:bot});
      });
      button.setAttribute('aria-label',tr('打开 '+label+' 设置','Open settings for '+label));
      if(bot.avatar){var avatar=node('span','ob-wp-bot-link-avatar');setAvatarPreview(avatar,bot.avatar,bot.color);button.appendChild(avatar);}
      button.appendChild(node('span','',label));list.appendChild(button);
    });
    details.appendChild(list);parent.appendChild(details);
  }
  function renderPreviewWarnings(parent,preview,allowExisting){
    var conflicts=array(preview.conflicts),warnings=array(preview.warnings),errors=array(preview.errors);
    if(conflicts.length){
      var conflictBox=pushCallout(parent,allowExisting?tr('已有名称匹配','Existing name matches'):tr('需要先处理的冲突','Conflicts to resolve'),allowExisting?tr('继续同一初始化批次会复用原记录；宿主仍会校验批次所有权。','Continuing this setup batch reuses its existing record; the host will still verify batch ownership.'):tr('宿主报告了冲突；当前不能应用此方案。','The host reported conflicts. This plan cannot be applied yet.'),allowExisting?'warning':'danger');
      appendTextList(conflictBox,conflicts);
    }
    if(errors.length){
      var errorBox=pushCallout(parent,tr('预览未通过','Preview needs attention'),'', 'danger');appendTextList(errorBox,errors);
    }
    if(warnings.length){
      var warningBox=node('details','ob-wp-callout ob-wp-warning-details is-warning');
      var important=warnings.find(function(item){return /空间群聊|群聊|group chat/i.test(valueText(item,''));});
      var summaryText=important?tr('提醒：','Note: ')+valueText(important,''):tr('提醒 · '+warnings.length+' 项','Warnings · '+warnings.length);
      warningBox.appendChild(node('summary','',summaryText));
      appendTextList(warningBox,warnings);
      parent.appendChild(warningBox);
    }
  }
  function addField(labelText,control,className){
    var label=node('label','ob-wp-field'+(className?' '+className:''));
    label.append(node('span','ob-wp-field-label',labelText),control);return label;
  }
  function createRoleCard(bot,index,draft,session,refreshActionState){
    var card=node('section','ob-wp-role');card.dataset.roleId=bot.roleId;
    var header=node('div','ob-wp-role-head');
    var include=node('input','');include.type='checkbox';include.checked=bot.selected;include.dataset.includeRole=bot.roleId;
    var includeLabel=node('label','ob-wp-include');includeLabel.append(include,node('span','',tr('加入此方案','Include in plan')));
    var avatar=node('button','ob-wp-role-avatar');avatar.type='button';setAvatarPreview(avatar,bot.avatar,bot.color);
    var heading=node('div','ob-wp-role-heading');
    var roleName=node('h3','ob-wp-role-title',bot.name||bot.roleId);roleName.dataset.roleTitle=bot.roleId;
    heading.appendChild(roleName);
    var leaderLabel=node('label','ob-wp-leader');
    var leader=node('input','');leader.type='radio';leader.name='ob-wp-leader-'+sequence;leader.value=bot.roleId;leader.checked=draft.leaderRoleId===bot.roleId;leader.disabled=!bot.selected;leader.dataset.leaderRole=bot.roleId;
    leaderLabel.append(leader,node('span','',tr('空间负责人','Workspace lead')));
    var editor=node('div','ob-wp-role-editor');editor.id='ob-wp-role-editor-'+sequence+'-'+index;editor.hidden=true;
    function settingsLabel(){return tr('打开 '+(bot.name||bot.roleId)+' 设置','Open settings for '+(bot.name||bot.roleId));}
    function toggleEditor(){editor.hidden=!editor.hidden;toggle.setAttribute('aria-expanded',String(!editor.hidden));avatar.setAttribute('aria-expanded',String(!editor.hidden));}
    var toggle=makeButton(tr('设置','Settings'),'ob-wp-role-toggle',toggleEditor);
    toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-controls',editor.id);
    avatar.setAttribute('aria-label',settingsLabel());avatar.setAttribute('aria-expanded','false');avatar.setAttribute('aria-controls',editor.id);avatar.addEventListener('click',toggleEditor);
    header.append(includeLabel,avatar,heading,leaderLabel,toggle);card.appendChild(header);
    var roleId=node('code','ob-wp-role-id',bot.roleId);
    var guidance=node('div','ob-wp-role-guidance');
    var reason=node('div','ob-wp-reason');
    reason.append(node('span','ob-wp-meta-label',tr('推荐原因','Why recommended')),node('p','',bot.reason||tr('未提供推荐原因。','No recommendation reason was provided.')));
    guidance.appendChild(reason);
    var requirementRows=array(bot.requirements);
    var todo=node('div','ob-wp-todo');
    todo.appendChild(node('span','ob-wp-meta-label',tr('待配置项','Needs setup')));
    if(requirementRows.length)appendTextList(todo,requirementRows,'ob-wp-todo-list');
    else todo.appendChild(node('p','',tr('预览未列出额外前提；账号与知识库仍未连接。','No additional requirements were listed; accounts and knowledge sources remain unconnected.')));
    guidance.appendChild(todo);
    var fieldset=node('fieldset','ob-wp-fields');fieldset.disabled=!bot.selected;
    fieldset.appendChild(roleId);
    var nameInput=node('input','ob-wp-control');nameInput.type='text';nameInput.maxLength=40;nameInput.value=bot.name;nameInput.required=true;nameInput.dataset.botField='name';nameInput.dataset.roleId=bot.roleId;
    fieldset.appendChild(addField(tr('名称','Name'),nameInput));
    var personaInput=node('textarea','ob-wp-control');personaInput.rows=4;personaInput.maxLength=8000;personaInput.value=bot.persona;personaInput.dataset.botField='persona';personaInput.dataset.roleId=bot.roleId;
    fieldset.appendChild(addField(tr('人设与职责','Persona and responsibility'),personaInput,'ob-wp-field-wide'));
    var avatarSelect=node('select','ob-wp-control');avatarSelect.dataset.botField='avatar';avatarSelect.dataset.roleId=bot.roleId;
    avatarIds().forEach(function(id){var option=node('option','',avatarLabel(id));option.value=id;avatarSelect.appendChild(option);});
    if(!avatarIds().includes(bot.avatar)){var fallback=node('option','',avatarLabel(bot.avatar));fallback.value=bot.avatar;avatarSelect.appendChild(fallback);}
    avatarSelect.value=bot.avatar;
    fieldset.appendChild(addField(tr('头像','Avatar'),avatarSelect));
    var executorSelect=node('select','ob-wp-control');executorSelect.dataset.botField='executorId';executorSelect.dataset.roleId=bot.roleId;
    [
      ['dsh',tr('DSH（本机 Harness）','DSH (local harness)')],
      ['pi',tr('Pi Agent Core','Pi Agent Core')],
      ['agent:codex',tr('Codex CLI','Codex CLI')]
    ].forEach(function(entry){var option=node('option','',entry[1]);option.value=entry[0];executorSelect.appendChild(option);});
    if(!Array.from(executorSelect.options).some(function(option){return option.value===bot.executorId;})){
      var unsupported=node('option','',tr('当前选择：','Current selection: ')+bot.executorId);unsupported.value=bot.executorId;executorSelect.appendChild(unsupported);
    }
    executorSelect.value=bot.executorId;
    fieldset.appendChild(addField(tr('主 Harness','Primary harness'),executorSelect));
    var modelInput=node('input','ob-wp-control');modelInput.type='text';modelInput.maxLength=120;modelInput.value=bot.model;modelInput.placeholder=tr('可留空；按 Harness 设置模型','Optional; configure model in the harness');modelInput.dataset.botField='model';modelInput.dataset.roleId=bot.roleId;
    fieldset.appendChild(addField(tr('模型 ID','Model ID'),modelInput));
    var boundary=node('p','ob-wp-access-state',tr('工具、屏幕与容器：关闭 · 知识与账号：未连接','Tools, screen and containers: off · knowledge and accounts: not connected'));
    fieldset.appendChild(boundary);
    editor.append(guidance,fieldset);card.appendChild(editor);
    var configSummary=node('span','ob-wp-role-config-summary');configSummary.dataset.roleConfig=bot.roleId;
    function updateConfigSummary(){configSummary.textContent=executorLabel(bot.executorId)+' · '+(bot.model?bot.model:tr('模型待配置','Model not set'));}
    updateConfigSummary();heading.appendChild(configSummary);
    function sync(){
      include.checked=bot.selected;
      leader.checked=draft.leaderRoleId===bot.roleId;leader.disabled=!bot.selected;
      fieldset.disabled=!bot.selected;
      roleName.textContent=bot.name||bot.roleId;
      avatar.setAttribute('aria-label',settingsLabel());
      avatarSelect.value=bot.avatar;setAvatarPreview(avatar,bot.avatar,bot.color);
    }
    include.addEventListener('change',function(){
      var selectedCount=draft.bots.filter(function(item){return item.selected;}).length;
      if(!include.checked&&selectedCount<=1){include.checked=true;setStatus(session,tr('至少保留一个 BOT。','Keep at least one BOT in the plan.'),'warning');return;}
      bot.selected=include.checked;
      if(!bot.selected&&draft.leaderRoleId===bot.roleId){var next=draft.bots.find(function(item){return item.selected;});draft.leaderRoleId=next?next.roleId:'';}
      sync();
      session.body.querySelectorAll('[data-leader-role]').forEach(function(input){
        var related=draft.bots.find(function(item){return item.roleId===input.dataset.leaderRole;});
        input.checked=draft.leaderRoleId===input.dataset.leaderRole;input.disabled=!related||!related.selected;
      });
      setStatus(session,'','info');refreshActionState();
    });
    leader.addEventListener('change',function(){if(leader.checked){draft.leaderRoleId=bot.roleId;setStatus(session,'','info');refreshActionState();}});
    [nameInput,personaInput,avatarSelect,executorSelect,modelInput].forEach(function(control){
      var eventName=control.tagName==='SELECT'?'change':'input';
      control.addEventListener(eventName,function(){
        bot[control.dataset.botField]=control.value;
        if(control===nameInput){roleName.textContent=bot.name||bot.roleId;avatar.setAttribute('aria-label',settingsLabel());}
        if(control===avatarSelect)setAvatarPreview(avatar,bot.avatar,bot.color);
        if(control===executorSelect||control===modelInput)updateConfigSummary();
        refreshActionState();
      });
    });
    card._sync=sync;
    return card;
  }
  function renderExistingPreview(session,existing,onOpenSettings){
    var body=session.body;
    var applied=existing.status==='applied';
    var message=applied?tr('这批方案已经应用，不会再次创建。','This plan has already been applied and will not create another batch.'):tr('已有此方案的批次记录。先在管理列表确认当前状态，再继续操作。','A batch record already exists for this plan. Check its current state in the management list before continuing.');
    pushCallout(body,applied?tr('已有初始化结果','Existing setup'):tr('已有批次记录','Existing batch'),message,'warning');
    var facts=node('dl','ob-wp-facts');
    [['批次 ID','Batch ID',existing.batchId],['状态','Status',displayStatus(existing.status)],['工作区','Workspace',existing.name],['Space ID','Space ID',existing.spaceId],['BOT 数','BOTs',array(existing.botIds).length]].forEach(function(row){
      if(row[2]===undefined||row[2]===null||row[2]==='')return;
      facts.append(node('dt','',tr(row[0],row[1])),node('dd','',row[2]));
    });
    body.appendChild(facts);
    if(existing.backupPath){var location=node('details','ob-wp-path-details');location.append(node('summary','',tr('查看备份位置','View backup location')),node('code','ob-wp-path',existing.backupPath));body.appendChild(location);}
    if(applied)appendBotSettings(body,existing,session,onOpenSettings,true);
    return null;
  }
  function openPreview(options){
    options=options||{};
    var preview=options.preview||{},draft=cloneDraft(preview.draft),existing=preview.existing||null;
    if(!draft.bots.some(function(bot){return bot.roleId===draft.leaderRoleId&&bot.selected;})){
      var firstSelected=draft.bots.find(function(bot){return bot.selected;});draft.leaderRoleId=firstSelected?firstSelected.roleId:'';
    }
    var session=makeSession(tr('审阅 BOT 方案','Review BOT plan'),tr('调整名称、职责和 Harness 后再写入本地工作区。','Review names, responsibilities and harnesses before writing to the local workspace.'));
    var footerCancel=makeButton(tr('取消','Cancel'),'ob-wp-secondary',function(){session.close();});
    var applyButton=makeButton(tr('初始化空间','Initialize workspace'),'ob-wp-primary');
    var busy=false;
    var resuming=!!(existing&&existing.status==='initializing');
    function valid(){
      return preview.ok===true&&(!existing||resuming)&&(resuming||array(preview.conflicts).length===0)&&String(preview.previewToken||'').length>0&&draft.name.trim().length>0&&draft.bots.some(function(bot){return bot.selected;})&&draft.bots.some(function(bot){return bot.roleId===draft.leaderRoleId&&bot.selected;});
    }
    function refreshActionState(){applyButton.disabled=busy||!valid();}
    pushCallout(session.body,'',tr('初始化只创建可编辑的 BOT 配置。工具、屏幕与容器权限保持关闭；知识来源和账号仍未连接。真实任务尚未验收。','Setup creates editable BOT configurations only. Tools, screen and container permissions stay off; knowledge sources and accounts remain unconnected. Real tasks have not been verified.'),'info');
    renderPreviewWarnings(session.body,preview,resuming);
    function showApplied(result){
      callCallback(options.onApplied,result);
      session.body.replaceChildren();
      pushCallout(session.body,tr('初始化方案已写入','Plan applied'),tr('OpenBot 已返回已应用批次回执。账号仍未连接，真实任务尚未验收。','OpenBot returned an applied batch receipt. Accounts remain unconnected and real tasks have not been verified.'),'success');
      var facts=node('dl','ob-wp-facts');
      [['批次 ID','Batch ID',result.batch.batchId],['状态','Status',displayStatus(result.batch.status)],['工作区','Workspace',result.batch.name],['Space ID','Space ID',result.batch.spaceId],['BOT 数','BOTs',array(result.batch.botIds).length]].forEach(function(row){if(row[2]!==undefined&&row[2]!==null&&row[2]!=='')facts.append(node('dt','',tr(row[0],row[1])),node('dd','',row[2]));});
      session.body.appendChild(facts);
      session.body.appendChild(node('p','ob-wp-access-state',tr('账号/知识源未连接；工具/屏幕/容器权限未授予。','Accounts and knowledge sources are unconnected; tools, screen and containers are not enabled.')));
      var settingsBatch=result.batch.draft?result.batch:Object.assign({},result.batch,{draft:draft});
      appendBotSettings(session.body,settingsBatch,session,options.onOpenSettings,true);
      setActions(session,[makeButton(tr('完成','Done'),'ob-wp-primary',function(){session.close();})]);setStatus(session,'','info');
    }
    async function applyPlan(){
      if(busy||!valid())return;
      busy=true;applyButton.disabled=true;setStatus(session,resuming?tr('正在继续同一初始化批次…','Resuming the same setup batch…'):tr('正在初始化空间…','Initializing workspace…'),'info');
      try{
        if(typeof options.invoke!=='function')throw new Error(tr('宿主工作区接口不可用。','The host workspace interface is unavailable.'));
        var result=await options.invoke('apply',{previewToken:preview.previewToken,draft:draft});
        if(result&&result.ok===false){busy=false;setStatus(session,valueText(result.message,tr('应用失败；草稿仍保留，可用同一预览令牌重试或取消。','Could not apply. The draft is preserved; retry with the same preview token or cancel.')),'error');refreshActionState();return;}
        if(!result||result.ok!==true){busy=false;setStatus(session,tr('没有收到应用结果。保留当前草稿与预览令牌，可安全重试或取消。','No application result was received. This draft and preview token are preserved; retry safely or cancel.'),'error');refreshActionState();return;}
        if(result.batch&&result.batch.batchId&&result.batch.status==='applied'){
          showApplied(result);return;
        }
        busy=false;setStatus(session,tr('批次尚未返回“已应用”状态。可用相同预览令牌和草稿继续初始化，或取消。','The batch is not yet marked applied. Continue with the same preview token and draft, or cancel.'),'warning');refreshActionState();
      }catch(error){
        busy=false;setStatus(session,(error&&error.message?error.message+' · ':'')+tr('草稿和预览令牌仍可用；同一请求可安全重试或取消。','The draft and preview token remain available; safely retry the same request or cancel.'),'error');refreshActionState();
      }
    }
    applyButton.addEventListener('click',applyPlan);
    if(existing){
      if(resuming){
        pushCallout(session.body,tr('初始化尚未完成','Setup is incomplete'),tr('继续操作会使用相同预览令牌和草稿，沿用这个耐久批次，不新建第二批。','Continue with the same preview token and draft. OpenBot will reuse this durable batch instead of creating another.'),'warning');
        renderExistingPreview(session,existing);
        applyButton.textContent=tr('继续初始化','Continue setup');
        setActions(session,[footerCancel,applyButton]);refreshActionState();return session.dialog;
      }
      var existingSettings=renderExistingPreview(session,existing,options.onOpenSettings);
      setActions(session,[footerCancel].concat(existingSettings?[existingSettings]:[]));
      refreshActionState();
      return session.dialog;
    }
    if(!String(preview.previewToken||''))pushCallout(session.body,tr('预览已失效','Preview unavailable'),tr('预览令牌缺失；请取消并重新导入方案。','The preview token is missing. Cancel and import the plan again.'),'danger');
    var workspaceName=node('input','ob-wp-control');workspaceName.type='text';workspaceName.maxLength=120;workspaceName.required=true;workspaceName.value=draft.name;workspaceName.dataset.workspaceName='true';
    var planHeader=node('div','ob-wp-plan-header-row');
    planHeader.appendChild(addField(tr('工作区名称','Workspace name'),workspaceName,'ob-wp-workspace-name'));
    var selectedSummary=node('p','ob-wp-selection-summary');planHeader.appendChild(selectedSummary);
    session.body.appendChild(planHeader);
    workspaceName.addEventListener('input',function(){draft.name=workspaceName.value;refreshActionState();});
    function updateSelectedSummary(){
      selectedSummary.textContent=tr('已选择 ','Selected ')+draft.bots.filter(function(bot){return bot.selected;}).length+tr(' / '+draft.bots.length+' 个 BOT',' / '+draft.bots.length+' BOTs');
    }
    updateSelectedSummary();
    var botList=node('div','ob-wp-role-list');
    if(!draft.bots.length)pushCallout(botList,tr('没有 BOT 可配置','No BOTs to configure'),tr('预览没有返回角色清单。请取消并重新生成方案。','The preview returned no roles. Cancel and regenerate the plan.'),'danger');
    var roleCards=draft.bots.map(function(bot,index){return createRoleCard(bot,index,draft,session,function(){refreshActionState();});});
    roleCards.forEach(function(card){botList.appendChild(card);});
    session.body.appendChild(botList);
    session.body.addEventListener('input',function(){updateSelectedSummary();});
    session.body.addEventListener('change',function(event){if(event.target.matches('[data-include-role]'))updateSelectedSummary();});
    setActions(session,[footerCancel,applyButton]);
    refreshActionState();
    return session.dialog;
  }

  function resetSummaryView(parent,summary){
    var facts=node('dl','ob-wp-facts');
    [['空间','Workspace',summary.name],['BOT','BOTs',countLabel(summary.botCount,' 个',' bots')],['保留的历史消息','Messages retained',countLabel(summary.messageCount,' 条',' messages')],['保留的执行记录','Execution records retained',countLabel(summary.taskCount,' 条',' records')],['保留的空间任务','Workspace tasks retained',countLabel(summary.unifiedTaskCount||0,' 项',' tasks')],['保留的记忆','Memories retained',countLabel(summary.memoryCount,' 项',' memories')],['备份目录','Backup root',summary.backupRoot]].forEach(function(row){
      if(row[2]===undefined||row[2]===null||row[2]==='')return;
      facts.append(node('dt','',tr(row[0],row[1])),node('dd','',row[2]));
    });
    parent.appendChild(facts);
  }
  function manage(options){
    options=options||{};
    var session=makeSession(tr('工作区方案管理','Workspace plan management'),tr('查看已应用方案，并为单个初始化批次预览安全重置范围。','Review applied plans and preview the reset scope for one setup batch.'));
    var batches=[],pendingReset=null,lastResult=null,loading=false,currentReset=null;
    function footerClose(){return makeButton(tr('关闭','Close'),'ob-wp-secondary',function(){session.close();});}
    function showManageError(error){
      session.body.replaceChildren();
      pushCallout(session.body,tr('无法读取批次','Could not load batches'),error&&error.message||tr('请重试。','Try again.'),'danger');
      setStatus(session,'','error');
      setActions(session,[makeButton(tr('重试','Retry'),'ob-wp-primary',loadList),footerClose()]);
    }
    function batchRow(batch){
      var article=node('article','ob-wp-batch');
      var top=node('div','ob-wp-batch-head');top.append(node('h3','',batch.name||tr('未命名工作区','Untitled workspace')),node('span','ob-wp-state',displayStatus(batch.status)));article.appendChild(top);
      var meta=[];
      if(batch.spaceId)meta.push(tr('Space ID：','Space ID: ')+batch.spaceId);
      if(batch.batchId)meta.push(tr('批次：','Batch: ')+batch.batchId);
      meta.push(tr('BOT ','BOTs ')+array(batch.botIds).length);
      article.appendChild(node('p','ob-wp-batch-meta',meta.join(' · ')));
      if(batch.backupPath){var path=node('details','ob-wp-path-details');path.append(node('summary','',tr('查看备份位置','View backup location')),node('code','ob-wp-path',batch.backupPath));article.appendChild(path);}
      if(batch.status==='applied')appendBotSettings(article,batch,session,options.onOpenSettings,false);
      var buttons=node('div','ob-wp-batch-actions');
      if(batch.status==='initializing'){
        if(typeof options.onContinueImport==='function')buttons.appendChild(makeButton(tr('重新导入原方案以继续','Reimport original plan to continue'),'ob-wp-secondary',function(){openSettings(session,options.onContinueImport,{batch:batch});}));
        else article.appendChild(node('p','ob-wp-batch-meta',tr('重新导入原方案文件即可继续此批次。','Reimport the original plan file to continue this batch.')));
      }
      if(batch.status==='applied'){
        var resetButton=makeButton(tr('预览重置…','Preview reset…'),'ob-wp-secondary',function(){previewReset(batch);});
        resetButton.disabled=loading||!!pendingReset;
        resetButton.title=pendingReset?tr('已有重置待处理。','A reset is already pending.'):'';
        buttons.appendChild(resetButton);
      }
      if(buttons.childElementCount)article.appendChild(buttons);return article;
    }
    function renderList(){
      session.title.textContent=tr('工作区方案管理','Workspace plan management');
      session.body.replaceChildren();
      if(pendingReset){
        var description=typeof pendingReset==='object'?valueText(pendingReset.message||pendingReset.status,''):'';
        pushCallout(session.body,tr('重置等待宿主处理','Reset pending with host'),description||tr('已有一个重置请求在处理中。请等待应用重启并在返回后查看状态。','A reset request is already in progress. Wait for the app to restart, then review its status.'),'warning');
      }
      if(lastResult&&lastResult.status==='reset'){
        pushCallout(session.body,tr('重置已完成','Reset complete'),lastResult.message||tr('宿主在重启后返回了重置完成记录。','The host returned a completed reset record after restart.'),'success');
        if(lastResult.backupPath){var completedBackup=node('details','ob-wp-path-details');completedBackup.append(node('summary','',tr('查看备份位置','View backup location')),node('code','ob-wp-path',lastResult.backupPath));session.body.appendChild(completedBackup);}
      }else if(lastResult&&lastResult.status==='cancelled'){
        pushCallout(session.body,tr('重置已取消','Reset cancelled'),(lastResult.message?lastResult.message+' · ':'')+tr('本次没有完成重置。若仍需重置，请重新预览范围后再试。','This reset did not complete. If you still want to reset, preview the scope again before retrying.'),'warning');
      }
      if(!batches.length){pushCallout(session.body,tr('还没有已应用的工作区方案','No applied workspace plans'),tr('完成一次方案应用后，批次会出现在这里。','Applied setup batches appear here.'),'info');}
      batches.forEach(function(batch){session.body.appendChild(batchRow(batch));});
      setActions(session,[makeButton(tr('刷新','Refresh'),'ob-wp-secondary',loadList),footerClose()]);
    }
    async function loadList(){
      if(loading)return;loading=true;setStatus(session,tr('正在读取方案批次…','Loading setup batches…'),'info');
      session.actions.querySelectorAll('button').forEach(function(button){button.disabled=true;});
      try{
        if(typeof options.invoke!=='function')throw new Error(tr('宿主工作区接口不可用。','The host workspace interface is unavailable.'));
        var result=await options.invoke('list',{});
        if(!result||result.ok!==true)throw new Error(valueText(result&&result.message,tr('无法读取方案列表。','Could not read the setup list.')));
        batches=array(result.batches);pendingReset=result.pendingReset||null;lastResult=result.lastResult||null;loading=false;setStatus(session,'','info');renderList();
      }catch(error){loading=false;showManageError(error);}
    }
    function renderResetPreview(batch,preview){
      currentReset={batch:batch,preview:preview};
      session.title.textContent=tr('预览空间重置','Preview workspace reset');
      session.body.replaceChildren();
      var summary=preview.summary||{};
      pushCallout(session.body,tr('重置范围','Reset scope'),tr('只移除此初始化批次创建的 BOT 和专属空间。重置开始前会先生成并验证完整备份；历史消息、任务和记忆归档，工作文件保留。其他空间及 Codex、DSH、Pi 的账户配置保留。OpenBot 将安全退出并重启。','This removes only the BOTs and dedicated space created by this setup batch. A complete backup is created and verified first; historical messages, tasks and memories are archived; work files are retained. Other spaces and Codex, DSH and Pi account settings are kept. OpenBot will safely quit and restart.'),'warning');
      resetSummaryView(session.body,summary);
      var conflicts=array(preview.conflicts);
      if(conflicts.length){var box=pushCallout(session.body,tr('当前无法重置','Reset is unavailable'),tr('宿主发现冲突；请取消操作并先解决。','The host found conflicts. Cancel and resolve them first.'),'danger');appendTextList(box,conflicts);}
      var ack=node('input','');ack.type='checkbox';ack.dataset.resetAcknowledgement='true';
      var ackLabel=node('label','ob-wp-reset-ack');ackLabel.append(ack,node('span','',tr('我已核对重置范围和备份要求。','I have reviewed the reset scope and backup requirement.')));session.body.appendChild(ackLabel);
      var retry=makeButton(tr('返回批次列表','Back to batches'),'ob-wp-secondary',function(){renderList();});
      var resetButton=makeButton(tr('备份并重启重置','Back up and restart to reset'),'ob-wp-danger');
      var busy=false;
      function update(){resetButton.disabled=busy||!ack.checked||conflicts.length>0||!preview.resetToken;}
      ack.addEventListener('change',update);resetButton.addEventListener('click',async function(){
        if(busy||!ack.checked||conflicts.length||!preview.resetToken)return;
        busy=true;update();setStatus(session,tr('正在请求宿主确认…','Requesting host confirmation…'),'info');
        try{
          if(typeof options.invoke!=='function')throw new Error(tr('宿主工作区接口不可用。','The host workspace interface is unavailable.'));
          var result=await options.invoke('reset',{resetToken:preview.resetToken,confirmation:'确认重置这个空间'});
          if(!result||result.ok!==true){
            busy=false;ack.checked=false;update();
            if(result&&(result.canceled||result.cancelled)){setStatus(session,tr('已取消；空间未重置。返回列表后可重新预览范围再试。','Cancelled. The space was not reset. Return to the list and preview the scope again to retry.'),'info');return;}
            setStatus(session,valueText(result&&result.message,tr('宿主没有安排重置；可重试或返回。','The host did not queue the reset. Retry or go back.')),'error');return;
          }
          session.body.replaceChildren();
          pushCallout(session.body,tr('正在安全退出并重启','Safely quitting and restarting'),tr('重置已交给宿主排队。备份验证和清理结果会在重启后通过批次列表回读；当前还不是完成回执。','The host queued the reset. Backup verification and cleanup results will be read from the batch list after restart; this is not yet a completion receipt.'),'warning');
          var resetState=typeof result.state==='object'&&result.state?result.state.status||result.state.phase||result.state.state:'';
          if(resetState||typeof result.state==='string')session.body.appendChild(node('p','ob-wp-reset-state',tr('宿主状态：','Host state: ')+valueText(resetState||result.state,'')));
          setStatus(session,'','info');
          setActions(session,[makeButton(tr('刷新批次状态','Refresh batch status'),'ob-wp-secondary',loadList),footerClose()]);
          pendingReset=result.pendingReset||{status:'pending'};
        }catch(error){
          busy=false;ack.checked=false;update();
          pushCallout(session.body,tr('没有收到重置回执','No reset receipt'),tr('备份和重置状态尚未确认。返回并刷新批次列表；只有在确认没有待处理重置后，再重新预览。','Backup and reset status are unconfirmed. Return and refresh the batch list; preview again only after confirming no reset is pending.'),'danger');
          setStatus(session,error&&error.message||tr('请求结果未知。','The request outcome is unknown.'),'error');
          setActions(session,[makeButton(tr('返回并刷新','Back and refresh'),'ob-wp-secondary',loadList),footerClose()]);
        }
      });
      setActions(session,[retry,resetButton]);update();
    }
    async function previewReset(batch){
      if(loading||pendingReset)return;loading=true;setStatus(session,tr('正在预览重置范围…','Previewing reset scope…'),'info');
      try{
        if(typeof options.invoke!=='function')throw new Error(tr('宿主工作区接口不可用。','The host workspace interface is unavailable.'));
        var preview=await options.invoke('reset-preview',{batchId:batch.batchId});
        if(!preview||preview.ok!==true)throw new Error(valueText(preview&&preview.message,tr('无法生成重置预览。','Could not preview the reset.')));
        loading=false;setStatus(session,'','info');renderResetPreview(batch,preview);
      }catch(error){loading=false;setStatus(session,error&&error.message||tr('无法预览重置。','Could not preview the reset.'),'error');renderList();setStatus(session,error&&error.message||tr('无法预览重置。','Could not preview the reset.'),'error');}
    }
    setActions(session,[footerClose()]);
    loadList();
    return session.dialog;
  }

  root.OpenBotWorkspacePlan={open:openPreview,manage:manage};
})(window);
