(function(root){
  'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
  var sessions=Object.create(null);
  function captureFocus(panel,control){
    var focusableGroup=control?.getAttribute('role')==='group'&&control.hasAttribute('tabindex');
    if(!control||!panel.contains(control)||!control.id||!/^[A-Za-z][A-Za-z0-9_-]*$/.test(control.id)||
      (!focusableGroup&&!/^(INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY)$/.test(control.tagName))||control.type==='password')return null;
    return {id:control.id,tagName:control.tagName,type:control.type,value:control.value,
      checked:control.id!=='cfg-task-reflection-enabled'&&/^(checkbox|radio)$/.test(control.type)?control.checked:undefined,
      start:control.selectionStart,end:control.selectionEnd,direction:control.selectionDirection,scrollTop:control.scrollTop};
  }
  function capture(panel){
    if(!panel||!panel.dataset.inspectorBot)return;
    var state=sessions[panel.dataset.inspectorBot]||(sessions[panel.dataset.inspectorBot]={sections:Object.create(null),scroll:0});
    panel.querySelectorAll('[data-inspector-drawer]').forEach(function(el){
      state.sections[el.dataset.inspectorDrawer]=el.hidden===false;
    });
    panel.querySelectorAll('details[data-inspector-section]').forEach(function(el){
      state.sections[el.dataset.inspectorSection]=el.open;
    });
    state.scroll=panel.scrollTop;
    var label=panel.querySelector('#cfg-tag-label'),type=panel.querySelector('#cfg-tag-type'),feedback=panel.querySelector('#cfg-tag-status');
    if(label&&type)state.tagDraft={label:label.value,type:type.value,message:feedback?feedback.textContent:''};
    var focused=document.activeElement;
    return {botId:panel.dataset.inspectorBot,focus:captureFocus(panel,focused),tagFocus:focused===label||focused===type?{
      id:focused.id,start:focused.selectionStart,end:focused.selectionEnd,direction:focused.selectionDirection
    }:null};
  }
  function el(tag,cls,text){
    var node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text!==undefined)node.textContent=text;
    return node;
  }
  function textButton(id,label,cls,handler){
    var btn=el('button',cls||'ob-tbtn primary',label);
    btn.type='button';
    if(id)btn.id=id;
    if(typeof handler==='function')btn.addEventListener('click',handler);
    return btn;
  }
  function mount(panel,bot,status,connection,previous){
    panel.dataset.inspectorBot=bot.id;
    var state=sessions[bot.id]||(sessions[bot.id]={sections:Object.create(null),scroll:0});

    function createDrawer(key,nodes){
      var list=(nodes||[]).filter(Boolean);
      var drawer=el('div','ob-insp-drawer');
      drawer.id='inspector-'+key;
      if(list.some(function(node){return node.id===drawer.id;}))drawer.id+='-drawer';
      drawer.dataset.inspectorDrawer=key;
      drawer.hidden=state.sections[key]!==true;
      list.forEach(function(node){drawer.appendChild(node);});
      return drawer;
    }
    function bindDrawerToggle(btn,drawer,key,labels){
      if(!btn||!drawer)return;
      btn.dataset.inspectorToggleFor=key;
      btn.setAttribute('aria-controls',drawer.id);
      var sync=function(open){
        drawer.hidden=!open;
        state.sections[key]=open;
        btn.setAttribute('aria-expanded',open?'true':'false');
        if(labels&&labels.closed&&labels.open){
          btn.textContent=open?labels.open:labels.closed;
        }
      };
      sync(state.sections[key]===true);
      btn.addEventListener('click',function(){sync(drawer.hidden);});
      return sync;
    }

    // Collect existing sections produced by renderConfig() before rebuilding layout.
    var nameInput=panel.querySelector('#cfg-name');
    var nameRow=nameInput&&nameInput.closest('.cfg-row');
    var basicSection=nameInput&&nameInput.closest('.cfg-section');
    var picker=panel.querySelector('.avatar-picker'),colors=panel.querySelector('.swatches');
    var colorRow=colors&&colors.closest('.cfg-row');
    var avatarRow=picker&&picker.closest('.cfg-row');
    var profileSource=panel.querySelector('.bot-profile-source');
    if(profileSource){
      var profileSummary=profileSource.querySelector('summary');
      var profileBody=profileSource.querySelector('dl');
      if(profileSummary&&profileBody){
        var flatSource=el('div','ob-insp-profile-source');
        flatSource.appendChild(el('div','cfg-title',profileSummary.textContent));
        flatSource.appendChild(profileBody);
        profileSource.replaceWith(flatSource);
        profileSource=flatSource;
      }
    }

    var screenWorkspace=panel.querySelector('.screen-workspace');
    var tagsSection=panel.querySelector('#inspector-tags');
    var taskReflectionSection=panel.querySelector('#inspector-task-reflection');
    var executorAssetsSection=panel.querySelector('#cfg-executor-assets');
    var modelSelect=panel.querySelector('#cfg-model');
    var modelSection=modelSelect&&modelSelect.closest('.cfg-section');
    var modelCustom=panel.querySelector('#cfg-model-custom');
    var connectionNodes=Array.from(panel.querySelectorAll(':scope > .cfg-section')).filter(function(section){
      var title=section.querySelector('.cfg-title');
      return title&&[
        tr('模型接入','API connection'),
        tr('API 配置','API connection'),
        tr('智能体','Agent'),
        tr('外部 AG-UI 执行器','External AG-UI executor')
      ].indexOf(title.textContent)>=0;
    });
    var providerSelect=panel.querySelector('#cfg-provider');
    var providerSection=providerSelect&&providerSelect.closest('.cfg-section');
    if(providerSection&&connectionNodes.indexOf(providerSection)<0)connectionNodes.push(providerSection);
    if(executorAssetsSection&&connectionNodes.indexOf(executorAssetsSection)<0)connectionNodes.push(executorAssetsSection);

    var toolsEnabled=panel.querySelector('#cfg-tools-enabled');
    var toolsSection=toolsEnabled&&toolsEnabled.closest('.cfg-section');
    var botPermRow=panel.querySelector('.cfg-perm-mode-row');
    var toolsSwitchLabel=toolsEnabled&&toolsEnabled.closest('label.tool-switch');
    var personaTextarea=panel.querySelector('#cfg-persona');
    var personaSection=personaTextarea&&personaTextarea.closest('.cfg-section');
    var personaLabel=panel.querySelector('#cfg-persona-label');
    var replyStyleBtn=panel.querySelector('[data-bot-reply-style]');
    var replyStyleSection=replyStyleBtn&&replyStyleBtn.closest('.cfg-section');

    var personalityMbti=panel.querySelector('#cfg-personality-mbti');
    var personalitySection=personalityMbti&&personalityMbti.closest('.cfg-section');
    var personalityInject=panel.querySelector('#cfg-personality-injection');
    var personalityCheckLabel=personalityInject&&personalityInject.closest('label.cfg-check');

    var tempSlider=panel.querySelector('#cfg-temp');
    var generationSection=tempSlider&&tempSlider.closest('.cfg-section');
    var channelsRow=panel.querySelector('.ch-row');
    var channelsSection=channelsRow&&channelsRow.closest('.cfg-section');
    var delBtn=panel.querySelector('#btn-del');
    var dangerSection=delBtn&&delBtn.closest('.cfg-section');

    // Clean up redundant headings in moved sub-sections
    if(generationSection){var gt=generationSection.querySelector('.cfg-title');if(gt)gt.remove();}
    if(channelsSection){var ct=channelsSection.querySelector('.cfg-title');if(ct)ct.remove();}
    if(dangerSection){var dt=dangerSection.querySelector('.cfg-title');if(dt)dt.remove();}
    if(toolsSection){var tt=toolsSection.querySelector('.cfg-title');if(tt)tt.remove();}
    if(tagsSection){var tagT=tagsSection.querySelector('.cfg-title');if(tagT)tagT.remove();}

    // Rebuild #config-panel DOM in Scheme A (Apple Inspector) order
    var frag=document.createDocumentFragment();

    // Standalone header (kept hidden inside #bot-right-pane via CSS)
    var header=el('div','inspector-header');
    var headerCopy=el('div','inspector-header-copy');
    var heading=el('h3','inspector-heading',tr('Bot 设置','Bot settings'));
    var targetName=String(bot.name||bot.id||tr('未命名 Bot','Untitled Bot'));
    var target=el('span','inspector-target-name',targetName);
    target.dataset.inspectorBotName=bot.id;
    target.title=targetName;
    headerCopy.append(heading,target);
    var close=el('button','inspector-close',tr('关闭','Close'));
    close.type='button';close.id='inspector-close';
    close.setAttribute('aria-label',tr('关闭 Bot 设置','Close Bot settings'));
    close.title=tr('关闭 Bot 设置','Close Bot settings');
    if(panel.closest&&panel.closest('#bot-right-pane'))close.hidden=true;
    close.addEventListener('click',function(){var toggle=document.getElementById('toggle-config');if(toggle)toggle.click();});
    header.append(headerCopy,close);
    frag.appendChild(header);

    // Top compact Identity Bar: Avatar + Name Input + Appearance toggle
    var idBar=el('div','ob-insp-id-bar');
    if(root.OpenBotAvatars){
      var avatarBadge=el('span','ob-insp-avatar');
      var identity=root.OpenBotAgentBrand?.createBotAgentIdentity?.(document,{bot:bot,showBotName:false});
      if(identity?.firstChild)avatarBadge.appendChild(identity);
      else avatarBadge.innerHTML=root.OpenBotAvatars.markup(bot.avatar,bot.color,{size:'mini'});
      idBar.appendChild(avatarBadge);
    }
    if(nameInput){
      var nameLabel=nameRow&&nameRow.querySelector('label[for="cfg-name"]');
      if(nameLabel){
        nameLabel.className='ob-sr-only';
        idBar.appendChild(nameLabel);
      }
      idBar.appendChild(nameInput);
    }
    var appearanceToggle=textButton('inspector-appearance-toggle',tr('形象与颜色','Avatar & color'),'ob-tbtn primary');
    idBar.appendChild(appearanceToggle);
    frag.appendChild(idBar);

    var scopeNote=el('p','inspector-scope-note',tr('修改直接对当前伙伴生效；复制到空间或克隆出的副本各自独立，互不影响。','Changes apply to this companion directly; copies in spaces or clones stay independent.'));
    scopeNote.dataset.uiDetailNote='true';
    frag.appendChild(scopeNote);

    var appearanceDrawer=createDrawer('appearance',[colorRow,avatarRow,profileSource]);
    bindDrawerToggle(appearanceToggle,appearanceDrawer,'appearance');
    frag.appendChild(appearanceDrawer);

    // Section 1 (First Screen): Model / Connection + Persona
    var modelSec=el('section','ob-sec');
    var modelSecHead=el('div','ob-sec-head');
    var modelSecTitle=el('span','ob-sec-title',bot.agent?tr('智能体与人设','Agent & persona'):tr('模型与人设','Model & persona'));
    var connToggle=textButton('inspector-connection-toggle',tr('连接设置','Connection'),'ob-tbtn primary');
    modelSecHead.append(modelSecTitle,connToggle);
    modelSec.appendChild(modelSecHead);

    if(modelSelect&&modelSection){
      var modelRow=el('div','ob-prop-row');
      var modelLabel=modelSection.querySelector('label[for="cfg-model"]')||el('label','ob-prop-label',tr('模型名称','Model name'));
      modelLabel.className='ob-prop-label';
      modelLabel.setAttribute('for','cfg-model');
      var modelRight=el('div','ob-prop-right');
      modelRight.appendChild(modelSelect);
      modelRow.append(modelLabel,modelRight);
      modelSec.appendChild(modelRow);
      if(modelCustom)modelSec.appendChild(modelCustom);
    }else{
      var agentRow=el('div','ob-prop-row inspector-agent-row');
      var agentCopy=el('div','ob-prop-copy');
      var plan=bot.executorBinding?.modelSource?.kind==='chatgpt-plan';
      var node=bot.executionLocation==='node';
      var agentId=node ? '' : plan ? 'openai' : bot.agent?.id;
      if(agentId && root.OpenBotAgentBrand?.createClientMark) {
        agentRow.appendChild(root.OpenBotAgentBrand.createClientMark(document,agentId,{size:16}));
      }
      agentCopy.append(
        el('span','ob-prop-label',node ? tr('节点模型','Node model') :
          plan ? tr('ChatGPT 订阅','ChatGPT plan') : bot.agent?.name||bot.agent?.id||tr('外部执行器','External executor')),
        el('span','ob-prop-sub inspector-connection-status',plan ? bot.model : connection||tr('已绑定执行器','Executor bound'))
      );
      agentRow.appendChild(agentCopy);
      var agentAction=panel.querySelector('#cfg-codex-login')||panel.querySelector('#cfg-unbind');
      if(agentAction&&agentAction.id==='cfg-codex-login'){
        var agentRight=el('div','ob-prop-right');
        agentRight.appendChild(el('span','ob-prop-val',tr('需登录','Sign in')));
        agentRow.appendChild(agentRight);
      }
      modelSec.appendChild(agentRow);
    }

    var connectionDrawer=createDrawer('connection',connectionNodes);
    bindDrawerToggle(connToggle,connectionDrawer,'connection');
    modelSec.appendChild(connectionDrawer);

    if(personaTextarea){
      var personaWrap=el('div','ob-insp-persona-wrap');
      var personaHead=el('div','ob-insp-persona-head');
      if(personaLabel){
        personaLabel.textContent=tr('说话方式与边界','Voice and boundaries');
        personaHead.appendChild(personaLabel);
      }else{
        personaHead.appendChild(el('span','cfg-title',tr('说话方式与边界','Voice and boundaries')));
      }
      if(replyStyleBtn){
        replyStyleBtn.className='ob-tbtn primary';
        personaHead.appendChild(replyStyleBtn);
      }
      personaWrap.append(personaHead,personaTextarea);
      modelSec.appendChild(personaWrap);
    }
    frag.appendChild(modelSec);

    // Section 2 (First Screen): Permissions, Tools, Task Reflection & Personality Switch
    var switchSec=el('section','ob-sec');
    var switchHead=el('div','ob-sec-head');
    switchHead.appendChild(el('span','ob-sec-title',tr('权限与行为开关','Permissions & switches')));
    switchSec.appendChild(switchHead);

    if(botPermRow){
      var permSelect=botPermRow.querySelector('#cfg-bot-permission-mode');
      var permLabel=botPermRow.querySelector('label[for="cfg-bot-permission-mode"]');
      var permNote=botPermRow.querySelector('#cfg-bot-permission-note');
      if(permSelect&&permLabel){
        var permRow=el('div','ob-prop-row');
        permLabel.className='ob-prop-label';
        permLabel.textContent=tr('授权策略','Approval policy');
        var permRight=el('div','ob-prop-right');
        permRight.appendChild(permSelect);
        permRow.append(permLabel,permRight);
        switchSec.appendChild(permRow);
        if(permNote){
          permNote.className='ob-sr-only';
          permSelect.setAttribute('aria-describedby','cfg-bot-permission-note');
          switchSec.appendChild(permNote);
        }
      }
    }

    if(toolsSwitchLabel&&toolsEnabled){
      toolsSwitchLabel.className='ob-insp-toggle-row';
      var toolsNote=toolsSwitchLabel.querySelector('#cfg-tools-note');
      if(toolsNote&&!bot.workspaceBinding)toolsNote.className='ob-sr-only';
      switchSec.appendChild(toolsSwitchLabel);
    }

    if(taskReflectionSection){
      taskReflectionSection.className='ob-insp-task-reflection';
      var trNote=taskReflectionSection.querySelector('#cfg-task-reflection-note');
      if(trNote)trNote.className='ob-sr-only';
      switchSec.appendChild(taskReflectionSection);
    }

    var personalityDrawer=null;
    if(personalitySection&&personalityInject){
      personalityInject.setAttribute('role','switch');
      personalityInject.classList.add('ob-switch-input');
      var curMbti=personalityMbti?personalityMbti.value:'';
      var styleSel=personalitySection.querySelector('#cfg-personality-style');
      var updatePersonaSub=function(){
        var m=personalityMbti?personalityMbti.value:'';
        var s=(styleSel&&styleSel.value&&styleSel.selectedOptions&&styleSel.selectedOptions[0])
          ?styleSel.selectedOptions[0].textContent:'';
        var parts=[m,s].filter(Boolean);
        pSub.textContent=parts.length?parts.join(' · '):tr('未设置 MBTI / 交互风格','No MBTI or style set');
        if(parts.length)delete pSub.dataset.uiDetailNote;
        else pSub.dataset.uiDetailNote='true';
      };
      var curStyleLabel=(styleSel&&styleSel.value&&styleSel.selectedOptions&&styleSel.selectedOptions[0])
        ?styleSel.selectedOptions[0].textContent:'';
      var summaryParts=[curMbti,curStyleLabel].filter(Boolean);
      var pRow=el('div','ob-prop-row');
      var pCopy=el('div','ob-prop-copy');
      var pLabel=el('label','ob-prop-label',tr('性格注入提示词','Personality prompt'));
      pLabel.setAttribute('for','cfg-personality-injection');
      var pSub=el('span','ob-prop-sub',summaryParts.length?summaryParts.join(' · '):tr('未设置 MBTI / 交互风格','No MBTI or style set'));
      if(!summaryParts.length)pSub.dataset.uiDetailNote='true';
      if(personalityMbti)personalityMbti.addEventListener('change',updatePersonaSub);
      if(styleSel)styleSel.addEventListener('change',updatePersonaSub);
      pCopy.append(pLabel,pSub);
      var pToggle=textButton('inspector-personality-toggle',tr('编辑','Edit'),'ob-tbtn primary');
      var pRight=el('div','ob-prop-right');
      pRight.append(pToggle,personalityInject);
      pRow.append(pCopy,pRight);
      switchSec.appendChild(pRow);

      var pTitle=personalitySection.querySelector('.cfg-title');
      if(pTitle)pTitle.remove();
      if(personalityCheckLabel)personalityCheckLabel.remove();
      personalityDrawer=createDrawer('personality',[personalitySection]);
      bindDrawerToggle(pToggle,personalityDrawer,'personality',{closed:tr('编辑','Edit'),open:tr('收起','Hide')});
      switchSec.appendChild(personalityDrawer);
    }
    frag.appendChild(switchSec);

    // Section 3: Low-frequency details with named triggers (ZERO triangles)
    var moreSec=el('section','ob-sec');
    var moreHead=el('div','ob-sec-head');
    moreHead.appendChild(el('span','ob-sec-title',tr('更多配置','More settings')));
    moreSec.appendChild(moreHead);
    var moreList=el('div','ob-insp-inline-list');

    if(generationSection&&tempSlider){
      var gRow=el('div','ob-prop-row');
      gRow.appendChild(el('span','ob-prop-label',tr('回复风格 · 生成参数','Generation & temperature')));
      var gRight=el('div','ob-prop-right');
      var gVal=el('span','ob-prop-val',String(tempSlider.value));
      tempSlider.addEventListener('input',function(){gVal.textContent=String(tempSlider.value);});
      var gToggle=textButton('inspector-generation-toggle',tr('查看详情','Details'),'ob-tbtn primary');
      gRight.append(gVal,gToggle);
      gRow.appendChild(gRight);
      moreList.appendChild(gRow);
      var gDrawer=createDrawer('generation',[generationSection]);
      bindDrawerToggle(gToggle,gDrawer,'generation',{closed:tr('查看详情','Details'),open:tr('收起','Hide')});
      moreList.appendChild(gDrawer);
    }

    var envNodes=[];
    if(toolsSection){
      Array.from(toolsSection.children).forEach(function(child){
        if(child!==toolsSwitchLabel&&child!==botPermRow)envNodes.push(child);
      });
    }
    if(screenWorkspace)envNodes.push(screenWorkspace);
    if(envNodes.length){
      var tRow=el('div','ob-prop-row');
      tRow.appendChild(el('span','ob-prop-label',tr('执行环境与屏幕','Runtime & browser screen')));
      var tRight=el('div','ob-prop-right');
      var screenStatusEl=el('span','ob-prop-val inspector-screen-status',status||'');
      var tToggle=textButton('inspector-tools-toggle',tr('查看详情','Details'),'ob-tbtn primary');
      tRight.append(screenStatusEl,tToggle);
      tRow.appendChild(tRight);
      moreList.appendChild(tRow);
      var tDrawer=createDrawer('tools',envNodes);
      tDrawer.id='inspector-tools';
      bindDrawerToggle(tToggle,tDrawer,'tools',{closed:tr('查看详情','Details'),open:tr('收起','Hide')});
      moreList.appendChild(tDrawer);
    }

    if(tagsSection){
      var tagCount=(Array.isArray(bot.tags)?bot.tags.length:0);
      var tagRow=el('div','ob-prop-row');
      tagRow.appendChild(el('span','ob-prop-label',tr('类型标签','Type tags')));
      var tagRight=el('div','ob-prop-right');
      tagRight.appendChild(el('span','ob-prop-val',tr(tagCount+' 个',String(tagCount))));
      var tagToggle=textButton('inspector-tags-toggle',tr('管理…','Manage…'),'ob-tbtn primary');
      tagRight.appendChild(tagToggle);
      tagRow.appendChild(tagRight);
      moreList.appendChild(tagRow);
      var tagDrawer=createDrawer('tags',[tagsSection]);
      bindDrawerToggle(tagToggle,tagDrawer,'tags',{closed:tr('管理…','Manage…'),open:tr('收起','Hide')});
      moreList.appendChild(tagDrawer);
    }

    if(channelsSection){
      var cRow=el('div','ob-prop-row');
      cRow.appendChild(el('span','ob-prop-label',tr('渠道绑定','Messaging channels')));
      var cRight=el('div','ob-prop-right');
      var cToggle=textButton('inspector-channels-toggle',tr('管理…','Manage…'),'ob-tbtn primary');
      cRight.appendChild(cToggle);
      cRow.appendChild(cRight);
      moreList.appendChild(cRow);
      var cDrawer=createDrawer('channels',[channelsSection]);
      bindDrawerToggle(cToggle,cDrawer,'channels',{closed:tr('管理…','Manage…'),open:tr('收起','Hide')});
      moreList.appendChild(cDrawer);
    }

    if(dangerSection){
      var dRow=el('div','ob-prop-row');
      dRow.appendChild(el('span','ob-prop-label',tr('副本与危险区','Clone & delete Bot')));
      var dRight=el('div','ob-prop-right');
      var dToggle=textButton('inspector-danger-toggle',tr('管理…','Manage…'),'ob-tbtn primary');
      dRight.appendChild(dToggle);
      dRow.appendChild(dRight);
      moreList.appendChild(dRow);
      var dDrawer=createDrawer('danger',[dangerSection]);
      bindDrawerToggle(dToggle,dDrawer,'danger',{closed:tr('管理…','Manage…'),open:tr('收起','Hide')});
      moreList.appendChild(dDrawer);
    }

    moreSec.appendChild(moreList);
    frag.appendChild(moreSec);

    // Clean up obsolete empty wrapper sections
    if(basicSection)basicSection.remove();
    if(modelSection)modelSection.remove();
    if(personaSection)personaSection.remove();
    if(replyStyleSection)replyStyleSection.remove();

    panel.replaceChildren(frag);
    panel.scrollTop=state.scroll;

    var label=panel.querySelector('#cfg-tag-label'),type=panel.querySelector('#cfg-tag-type'),feedback=panel.querySelector('#cfg-tag-status');
    if(state.tagDraft&&label&&type){
      label.value=state.tagDraft.label;
      type.value=['role','style','skill','custom'].includes(state.tagDraft.type)?state.tagDraft.type:'role';
      if(feedback){feedback.textContent=state.tagDraft.message||'';feedback.hidden=!feedback.textContent;feedback.classList.toggle('error',Boolean(feedback.textContent));}
      if(state.tagDraft.message)label.setAttribute('aria-invalid','true');
    }
    var focus=previous&&previous.botId===bot.id&&(previous.focus||previous.tagFocus);
    var control=focus&&panel.querySelector('#'+focus.id);
    var active=document.activeElement;
    var unchanged=control&&(!focus.tagName||focus.tagName===control.tagName&&focus.type===control.type)&&
      (focus.value===undefined||focus.value===control.value)&&(focus.checked===undefined||focus.checked===control.checked);
    if(unchanged&&!control.disabled&&control.getClientRects().length&&(!control.checkVisibility||control.checkVisibility())&&
      (!active||active===document.body||panel.contains(active))){
      control.focus({preventScroll:true});
      if(typeof focus.start==='number'&&typeof control.setSelectionRange==='function')control.setSelectionRange(focus.start,focus.end,focus.direction);
      if(typeof focus.scrollTop==='number')control.scrollTop=focus.scrollTop;
    }
  }
  function taskReflectionMarkup(enabled,prefix){
    var html =
    '<div class="cfg-section" id="inspector-task-reflection">'
    + '<label class="tool-switch" for="cfg-task-reflection-enabled">'
    + '<input type="checkbox" role="switch" id="cfg-task-reflection-enabled" aria-labelledby="cfg-task-reflection-label" aria-describedby="cfg-task-reflection-note"'
    + (enabled ? ' checked' : '') + '>'
    + '<span class="tool-switch-main"><span class="tool-switch-title" id="cfg-task-reflection-label">' + tr('任务复盘', 'Task reflection') + '</span>'
    + '<span class="tool-switch-note" id="cfg-task-reflection-note">' + tr('任务执行或验收后，评估哪些做法可以复用，并存为草稿。', 'After a task runs or is checked, review which methods can be reused and save them as drafts.') + '</span></span></label>'
    + '<div class="cfg-note" id="cfg-task-reflection-status" role="status" hidden></div>'
    + '<div id="cfg-task-reflection-drafts" hidden><div class="cfg-title" id="cfg-task-reflection-drafts-label">' + tr('最近的任务复盘', 'Recent task reflections') + '</div>'
    + '<ul class="cfg-note" id="cfg-task-reflection-draft-list" aria-labelledby="cfg-task-reflection-drafts-label"></ul></div>'
    + '<div id="cfg-task-reflection-steward" hidden><div class="cfg-note" id="cfg-task-reflection-summary"></div>'
    + '<button type="button" class="btn" id="cfg-task-reflection-review" aria-describedby="cfg-task-reflection-summary" hidden>' + tr('交给 RsiBot 评估', 'Ask RsiBot to review') + '</button>'
    + '<div class="cfg-note" id="cfg-task-reflection-review-status" role="status" hidden></div></div></div>';
    return prefix ? html.replaceAll('cfg-task-reflection',prefix+'-task-reflection')
      .replace('id="inspector-task-reflection"','id="'+prefix+'-task-reflection"') : html;
  }
  function mountTaskReflection(panel,bot,scope){
    var prefix=scope.prefix||'cfg';
    var id=function(suffix){return '#'+prefix+'-task-reflection-'+suffix;};
    var input=panel.querySelector(id('enabled'));
    if(!input)return;
    var status=panel.querySelector(id('status'));
    var drafts=panel.querySelector(id('drafts'));
    var list=panel.querySelector(id('draft-list'));
    var steward=panel.querySelector(id('steward'));
    var summary=panel.querySelector(id('summary'));
    var review=panel.querySelector(id('review'));
    var reviewStatus=panel.querySelector(id('review-status'));
    var toggle=scope.toggle||null;
    var key=scope.instanceId?[scope.spaceId,bot.id,scope.instanceId].join(':'):bot.id;
    var session=sessions[key]||(sessions[key]={});
    var setting=session.taskReflection||(session.taskReflection={});
    var revision=Number.isSafeInteger(bot.settingsRevision)&&bot.settingsRevision>=0?bot.settingsRevision:0;
    function current(){
      return input.isConnected&&(!scope.instanceId?panel.dataset.inspectorBot===String(bot.id):true)&&scope.isCurrent();
    }
    function savedValue(){
      return setting.confirmed&&(scope.instanceId||setting.confirmed.revision>revision)
        ? setting.confirmed.enabled : bot.taskReflectionEnabled!==false;
    }
    function request(params){
      return scope.request(Object.assign({botId:bot.id,spaceId:scope.spaceId},
        scope.instanceId?{instanceId:scope.instanceId}:{},params));
    }
    function sync(){
      if(!input.isConnected)return;
      input.checked=savedValue();
      input.disabled=!scope.request||Boolean(scope.instanceId&&!setting.confirmed);
      if(setting.pending)input.setAttribute('aria-disabled','true');
      else input.removeAttribute('aria-disabled');
      status.classList.toggle('error',Boolean(setting.failed));
      status.textContent=!scope.request ? tr('此版本无法保存任务复盘设置。','This version cannot save task reflection settings.')
        : setting.pending ? tr('正在保存…','Saving…')
        : setting.failed ? tr('任务复盘设置未能保存，请重试。','Could not save task reflection settings. Try again.') : '';
      status.hidden=!status.textContent;
    }
    input.addEventListener('change',function(){
      var enabled=input.checked;
      input.checked=savedValue();
      if(!current()||!scope.request||setting.pending||enabled===input.checked)return;
      var expectedRevision=setting.confirmed?Math.max(revision,setting.confirmed.revision):revision;
      setting.failed=false;
      var pending=Promise.resolve().then(function(){
        return request({action:'setEnabled',enabled:enabled,expectedRevision:expectedRevision});
      }).then(function(result){
        if(!result||result.ok!==true||result.botId!==bot.id||result.enabled!==enabled||
          !Number.isSafeInteger(result.revision)||result.revision<expectedRevision){
          setting.failed=true;
          return;
        }
        setting.confirmed=result;
      }).catch(function(){setting.failed=true;}).finally(function(){
        setting.pending=null;
        if(current())sync();
      });
      setting.pending=pending;
      sync();
    });
    if(setting.pending)setting.pending.then(function(){if(current())sync();});
    sync();

    var reviews=setting.reviews||(setting.reviews=new Map());
    function syncReview(){
      if(!current())return;
      var state=reviews.get(scope.spaceId);
      review.disabled=Boolean(state?.pending);
      reviewStatus.classList.toggle('error',state?.result===false);
      reviewStatus.textContent=state?.pending ? tr('正在交办…','Sending to RsiBot…')
        : state?.result===true ? tr('已交给 RsiBot 评估。','Sent to RsiBot for review.')
        : state?.result===false ? tr('交办未成功，请重试。','Could not send the review. Try again.') : '';
      reviewStatus.hidden=!reviewStatus.textContent;
    }
    review.addEventListener('click',function(){
      if(!current()||!scope.request||review.hidden||reviews.get(scope.spaceId)?.pending)return;
      var state={};
      reviews.set(scope.spaceId,state);
      state.pending=Promise.resolve().then(function(){
        return request({action:'review'});
      }).then(function(result){
        state.result=Boolean(result?.ok===true&&result.taskId);
      }).catch(function(){state.result=false;}).finally(function(){
        state.pending=null;
        syncReview();
      });
      syncReview();
    });
    var pendingReview=reviews.get(scope.spaceId)?.pending;
    if(pendingReview)pendingReview.then(syncReview);

    var requestNumber=0;
    function loadDrafts(){
      var serial=++requestNumber;
      var shown=scope.instanceId?toggle?.open:true;
      if(!scope.request||!current()||!shown)return;
      Promise.resolve().then(function(){
        return request({action:'list'});
      }).then(function(result){
        if(!current()||serial!==requestNumber||result?.ok!==true||!Array.isArray(result.candidates))return;
        if(scope.instanceId&&result.policy&&Number.isSafeInteger(result.policy.revision)&&
          (!setting.confirmed||result.policy.revision>=setting.confirmed.revision)){
          setting.confirmed=result.policy;
          sync();
        }
        var reasons={
          plan:tr('可复用的执行计划','Reusable execution plan'),
          checked:tr('通过验收的做法','Method verified by acceptance checks'),
          repair:tr('可复用的排查或修复做法','Reusable troubleshooting or repair method')
        };
        var recent=result.candidates.filter(function(candidate){return candidate&&typeof candidate.title==='string';})
          .sort(function(a,b){return b.at-a.at;}).slice(0,3);
        list.replaceChildren();
        recent.forEach(function(candidate){
          var item=document.createElement('li');
          var title=document.createElement('strong');
          title.textContent=candidate.title||tr('任务复盘','Task reflection');
          item.appendChild(title);
          var fields=[
            [tr('状态','Status'),candidate.draft?tr('草稿','Draft'):tr('观察中','Observing')],
            [tr('计划','Plan'),Array.isArray(candidate.plan)&&candidate.plan.join(' · ')],
            [tr('验收标准','Acceptance criteria'),Array.isArray(candidate.criteria)&&candidate.criteria.join(' · ')],
            [tr('原因','Reason'),Object.prototype.hasOwnProperty.call(reasons,candidate.reason)&&reasons[candidate.reason]],
            [tr('类技能','Class skill'),({
              'new-skill':tr('建议新增','Suggest adding a skill'),
              'update-skill':tr('建议更新现有技能','Suggest updating the existing skill'),
              'covered':tr('已有技能覆盖','Covered by an existing skill'),
              'needs-review':tr('待核对相似技能','Review similar skills')
            })[candidate.classRecommendation?.kind]]
          ];
          fields.forEach(function(field){
            if(!field[1])return;
            var line=document.createElement('div');
            line.textContent=field[0]+tr('：',': ')+field[1];
            item.appendChild(line);
          });
          if(Number.isSafeInteger(candidate.occurrences)&&candidate.occurrences>0){
            var frequency=document.createElement('div');
            var total=candidate.occurrences;
            frequency.textContent=tr('累计出现 '+total+' 次','Observed '+total+(total===1?' time':' times'));
            if(Number.isSafeInteger(candidate.recentOccurrences)&&candidate.recentOccurrences>=0){
              var recentCount=candidate.recentOccurrences;
              frequency.textContent+=tr('，近 30 天 '+recentCount+' 次',', '+recentCount+' in the last 30 days');
            }
            item.appendChild(frequency);
          }
          var submitDraft=candidate.canReviewClass===true;
          var verifySource=candidate.canVerifySource===true&&result.stewardAvailable===true;
          if(scope.instanceId&&(submitDraft||verifySource)){
            var submit=document.createElement('button');
            submit.type='button';submit.className='btn';
            submit.textContent=submitDraft?tr('送审类技能草案','Prepare class skill draft'):tr('请 RsiBot 验收原交付','Ask RsiBot to verify the delivery');
            submit.addEventListener('click',function(){
              if(!current()||submit.disabled)return;
              submit.disabled=true;
              Promise.resolve(request({action:submitDraft?'classDraft':'verifySource',reflectionId:candidate.id})).then(function(answer){
                if(!current())return;
                var message=document.createElement('p');message.setAttribute('role','status');
                message.textContent=answer?.ok ? (submitDraft?tr('已加入实例经验待审。','Added to instance experience for review.')
                  : answer.status==='pass'?tr('独立验收已通过。','Independent review passed.')
                  : tr('已收到验收回执，请在原任务核对结果。','The review finished. Check the receipt in the original task.'))
                  : (answer?.message||tr('操作未完成，请核对原任务和当前配置。','Check the source task and current settings.'));
                item.appendChild(message);
                if(!answer?.ok)submit.disabled=false;
                if(!submitDraft&&answer?.status==='pass')loadDrafts();
              }).catch(function(){if(current())submit.disabled=false;});
            });
            item.appendChild(submit);
          }
          list.appendChild(item);
        });
        drafts.hidden=recent.length===0;
        var candidateCount=result.steward?.candidateCount, repeatCount=result.steward?.repeatCount;
        var hasFeedbackSummary=Number.isSafeInteger(candidateCount)&&Number.isSafeInteger(repeatCount);
        var unavailable=result.stewardAvailable===false;
        steward.hidden=!(hasFeedbackSummary||(unavailable&&recent.length>0));
        if(!steward.hidden){
          var summaryText=hasFeedbackSummary?tr(candidateCount+' 条复盘草稿，其中 '+repeatCount+' 条重复出现。',
            candidateCount+(candidateCount===1?' reflection draft, ':' reflection drafts, ')+repeatCount+' recurring.') : '';
          var availabilityText=unavailable?tr('当前空间的 RsiBot 评估不可用。','RsiBot review is unavailable in this space.') : '';
          summary.textContent=[summaryText,availabilityText].filter(Boolean).join(' ');
          review.hidden=unavailable||!hasFeedbackSummary||(result.steward.observedCount||candidateCount)<=0;
          syncReview();
        }
      }).catch(function(){});
    }
    toggle?.addEventListener(scope.instanceId?'toggle':'click',loadDrafts);
    input.refreshTaskReflection=function(event){
      if(event.spaceId===scope.spaceId&&event.botId===bot.id)loadDrafts();
    };
    loadDrafts();
  }
  function updateConnection(panel,botId,status){
    if(!panel || panel.dataset.inspectorBot!==String(botId))return;
    var node=panel.querySelector('.inspector-connection-status');
    if(node && node.textContent!==status)node.textContent=status;
  }
  function updateScreen(panel,status){
    var node=panel&&panel.querySelector('.inspector-screen-status');
    if(node)node.textContent=status;
  }
  function connectionTarget(panel){
    if (!panel) return null;
    // Use the control that owns the active connection. The optional API
    // picker can remain in the DOM when a native executor is selected.
    return panel.querySelector('#cfg-claude-route, #cfg-node-connection, #cfg-codex-login')
      || panel.querySelector('#cfg-provider:not(:disabled)')
      || panel.querySelector('#cfg-unbind') || panel.querySelector('#inspector-connection-toggle');
  }
  function reveal(control){
    if(!control)return;
    var panel=control.closest&&control.closest('#config-panel');
    for(var parent=control.parentElement;parent&&parent!==panel;parent=parent.parentElement){
      if(parent.dataset&&parent.dataset.inspectorDrawer&&parent.hidden){
        var key=parent.dataset.inspectorDrawer;
        parent.hidden=false;
        var toggleBtn=panel&&panel.querySelector('[data-inspector-toggle-for="'+key+'"]');
        if(toggleBtn)toggleBtn.setAttribute('aria-expanded','true');
        var state=panel&&panel.dataset.inspectorBot&&(sessions[panel.dataset.inspectorBot]||(sessions[panel.dataset.inspectorBot]={sections:Object.create(null),scroll:0}));
        if(state)state.sections[key]=true;
      }
      if(parent.tagName==='DETAILS')parent.open=true;
    }
    control.focus();
  }
  var bridge=root.grokbot;
  bridge?.onBotTaskReflectionChanged?.(function(event){
    document.querySelectorAll('input[id$="-task-reflection-enabled"]').forEach(function(input){input.refreshTaskReflection?.(event);});
  });
  root.OpenBotInspector={capture:capture,mount:mount,taskReflectionMarkup:taskReflectionMarkup,mountTaskReflection:mountTaskReflection,updateScreen:updateScreen,updateConnection:updateConnection,connectionTarget:connectionTarget,reveal:reveal};
})(window);
