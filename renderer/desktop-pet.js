(function(){
  'use strict';
  var tr=function(zh,en){return window.OpenBotI18n?window.OpenBotI18n.t(zh,en):zh;};
  if(window.OpenBotI18n)window.OpenBotI18n.localize(document);
  var api=window.openbotPet,view=null,count=0,reactionUntil=0,reactionTimer=null,lastTouch=0,lastAttention='';
  var hovered=false,manualExpanded=null,expandBusy=false,queuedExpansion=null,hoverReleaseTimer=null;
  var $=function(id){return document.getElementById(id);};
  var panel=$('pet-panel'),details=$('pet-details'),more=$('pet-more'),moreToggle=$('pet-more-toggle');
  var validEdges=['free','top','bottom','left','right'];
  var statusText={
    idle:function(){return tr('待命','Ready');},
    running:function(){return tr('执行中','Running');},
    queued:function(){return tr('排队中','Queued');},
    thinking:function(){return tr('思考中','Thinking');},
    working:function(){return tr('工作中','Working');},
    waiting:function(){return tr('待审批','Needs approval');},
    done:function(){return tr('已完成','Done');},
    error:function(){return tr('出错','Error');},
    interrupted:function(){return tr('已中断','Interrupted');}
  };
  function isCount(value){return Number.isSafeInteger(value)&&value>=0;}
  function showError(message){
    $('pet-error').textContent=message||tr('主窗口暂时无法连接，请重试。','The main window is unavailable. Try again.');
    $('pet-error').hidden=false;
  }
  function clearError(){
    $('pet-error').textContent='';
    $('pet-error').hidden=true;
  }
  function setManualExpanded(value){
    manualExpanded=value;
    clearTimeout(hoverReleaseTimer);
    hoverReleaseTimer=null;
    if(value===false&&!hovered){
      hoverReleaseTimer=window.setTimeout(function(){
        if(!hovered&&manualExpanded===false)manualExpanded=null;
      },180);
    }
  }
  function scheduleManualRelease(){
    if(manualExpanded!==false)return;
    clearTimeout(hoverReleaseTimer);
    hoverReleaseTimer=window.setTimeout(function(){
      if(!hovered&&manualExpanded===false)manualExpanded=null;
    },180);
  }
  function renderCounts(next,presence){
    var activity=next.activity&&typeof next.activity==='object'?next.activity:{};
    var active=isCount(activity.activeCount)?activity.activeCount:null;
    if(active===null&&!Object.prototype.hasOwnProperty.call(next,'activity')&&isCount(presence.activeCount))active=presence.activeCount;
    var waiting=isCount(activity.waitingCount)?activity.waitingCount:null;
    var tasks=isCount(activity.taskCount)?activity.taskCount:null;
    var parts=[];
    if(tasks!==null&&tasks>0)parts.push(tr('任务','Tasks')+' '+tasks);
    if(active!==null&&active>0)parts.push(tr('运行','Active')+' '+active);
    $('pet-counts').textContent=parts.join('　');
    var attention=presence.status==='waiting'||(waiting!==null&&waiting>0);
    var showWaitCount=waiting!==null&&waiting>0;
    var waitCountLabel=waiting===null?'':waiting===1?tr('1 项','1 approval'):tr(waiting+' 项',waiting+' approvals');
    $('pet-attention').textContent=showWaitCount?(presence.status==='waiting'?waitCountLabel:tr('待审批 '+waiting+' 项','Approvals '+waiting)):'';
    $('pet-attention').hidden=!showWaitCount;
    $('pet-open').dataset.attention=attention?'true':'false';
    return {activeCount:active,waitingCount:waiting,taskCount:tasks,attention:attention};
  }
  function render(next){
    if(next)view=next;
    if(!view)return;
    var bot=view.bot,p=view.presence||{status:'idle'};
    var status=typeof p.status==='string'?p.status:'idle';
    var layout=view.layout&&typeof view.layout==='object'?view.layout:{};
    var edge=validEdges.indexOf(layout.edge)>=0?layout.edge:'free';
    var orientation=layout.orientation==='vertical'||layout.orientation==='horizontal'?layout.orientation:(edge==='left'||edge==='right'?'vertical':'horizontal');
    var expanded=layout.expanded===true;
    var mode=view.mode==='quiet'||view.mode==='lively'||view.mode==='natural'?view.mode:'natural';
    document.body.dataset.companionMode=mode;
    document.body.dataset.presence=status;
    document.body.dataset.edge=edge;
    document.body.dataset.orientation=orientation;
    document.body.dataset.expanded=expanded?'true':'false';
    panel.dataset.expanded=expanded?'true':'false';
    details.hidden=!expanded;
    $('pet-details-toggle').setAttribute('aria-expanded',expanded?'true':'false');
    $('pet-details-toggle').textContent=expanded?tr('收起详情','Hide details'):tr('详情','Details');
    $('pet-name').textContent=bot?bot.name:'OpenBot';
    $('pet-name').title=(bot?bot.name+' · ':'')+tr('拖动这里移动伙伴','Drag here to move your companion');
    var effectiveAvatar=bot?bot.avatar:'';
    if(bot&&typeof effectiveAvatar==='string'&&effectiveAvatar.indexOf('agent-')===0&&window.OpenBotCharacters&&Array.isArray(window.OpenBotCharacters.characters)&&window.OpenBotCharacters.characters.length){
      var seed=String(bot.id||bot.name||effectiveAvatar),hash=2166136261;
      for(var i=0;i<seed.length;i++)hash=Math.imul(hash^seed.charCodeAt(i),16777619)>>>0;
      effectiveAvatar='pal-'+window.OpenBotCharacters.characters[hash%window.OpenBotCharacters.characters.length].id;
    }
    var avatar=bot?[bot.id,effectiveAvatar,bot.color].join(':'):'';
    if($('pet-avatar').dataset.key!==avatar){
      $('pet-avatar').dataset.key=avatar;
      $('pet-avatar').innerHTML=bot&&window.OpenBotAvatars?window.OpenBotAvatars.markup(effectiveAvatar,bot.color,{size:'companion'}):'';
      reactionUntil=0;
    }
    var secondBot=view.secondaryBot&&view.secondaryBot.id?view.secondaryBot:null;
    var showInlineSecond=Boolean(secondBot&&!view.separateWindows);
    var secondTouch=$('pet-touch-secondary'),secondHolder=$('pet-avatar-secondary');
    document.body.dataset.dualPets=(secondBot||view.partner)?'true':'false';
    document.body.dataset.separateWindows=view.separateWindows?'true':'false';
    if(secondTouch&&secondHolder){
      secondTouch.hidden=!showInlineSecond;
      secondTouch.disabled=!showInlineSecond;
      if(showInlineSecond){
        var secondAvatar=secondBot.avatar||'orbit';
        if(typeof secondAvatar==='string'&&secondAvatar.indexOf('agent-')===0&&window.OpenBotCharacters&&Array.isArray(window.OpenBotCharacters.characters)&&window.OpenBotCharacters.characters.length){
          var sSeed=String(secondBot.id||secondBot.name||secondAvatar),sHash=2166136261;
          for(var j=0;j<sSeed.length;j++)sHash=Math.imul(sHash^sSeed.charCodeAt(j),16777619)>>>0;
          secondAvatar='pal-'+window.OpenBotCharacters.characters[sHash%window.OpenBotCharacters.characters.length].id;
        }
        var secondKey=[secondBot.id,secondAvatar,secondBot.color].join(':');
        if(secondHolder.dataset.key!==secondKey){
          secondHolder.dataset.key=secondKey;
          secondHolder.innerHTML=window.OpenBotAvatars?window.OpenBotAvatars.markup(secondAvatar,secondBot.color,{size:'companion'}):'';
        }
        secondTouch.setAttribute('aria-label',tr('摸摸','Pet ')+secondBot.name);
        var secondStatus=typeof secondBot.status==='string'?secondBot.status:'idle';
        secondTouch.dataset.pose=secondStatus==='running'?'working':secondStatus;
        if(Date.now()>=reactionUntil&&window.OpenBotAvatars){
          window.OpenBotAvatars.setExpression(secondHolder.querySelector('.ob-avatar'),secondStatus);
        }
      }else{
        secondHolder.dataset.key='';
        secondHolder.innerHTML='';
      }
    }
    $('pet-touch').disabled=!bot;
    $('pet-touch').setAttribute('aria-label',bot?tr('摸摸','Pet ')+bot.name:tr('先创建一个机器人','Create a Bot first'));
    $('pet-status').textContent=bot?(statusText[status]?statusText[status]():p.label||''):tr('还没有伙伴','No companion yet');
    var counts=renderCounts(view,p);
    $('pet-open').textContent=!bot?tr('去创建伙伴','Create a Bot'):counts.attention?tr('去处理审批','Review approval'):status==='done'?tr('看看结果','View results'):status==='error'||status==='interrupted'?tr('查看原因','View details'):tr('回到聊天','Back to chat');
    var attentionStatus=status==='waiting'||status==='error'||status==='interrupted'||counts.waitingCount>0;
    var attentionKey=attentionStatus?status+':'+(counts.waitingCount||0):'';
    if(attentionStatus&&attentionKey!==lastAttention){
      reactionUntil=0;
      clearTimeout(reactionTimer);
      reactionTimer=null;
    }
    lastAttention=attentionKey;
    if(Date.now()>=reactionUntil){
      $('pet-speech').textContent=bot&&window.OpenBotCompanion?window.OpenBotCompanion.line(status,view.mode):tr('先到 OpenBot 里认识一个伙伴吧。','Create a Bot in OpenBot to meet your companion.');
      var pose=status==='running'?'working':status;
      $('pet-touch').dataset.pose=pose;
      if(window.OpenBotAvatars)window.OpenBotAvatars.setExpression($('pet-avatar').querySelector('.ob-avatar'),status);
      renderReminders();
    }
    panel.setAttribute('aria-label',bot?tr('桌面伙伴：','Desktop companion: ')+bot.name+(secondBot?' · '+secondBot.name:''):tr('OpenBot 桌面伙伴','OpenBot Companion'));
    if(hovered&&manualExpanded!==false&&!expanded)requestExpansion(true,false);
  }
  function botStatusBubble(botObj,statusStr,actObj,idleText){
    if(!botObj)return null;
    var shortName=String(botObj.name||'Bot').slice(0,14);
    var hint=botObj.sessionHint&&typeof botObj.sessionHint==='object'?botObj.sessionHint:null;
    var title=(hint&&hint.topic)?String(hint.topic):shortName;
    var detail=(hint&&hint.detail)?String(hint.detail):'';
    var waiting=actObj&&isCount(actObj.waitingCount)?actObj.waitingCount:0;
    var active=actObj&&isCount(actObj.activeCount)?actObj.activeCount:0;
    var tasks=actObj&&isCount(actObj.taskCount)?actObj.taskCount:0;
    if(statusStr==='waiting'||waiting>0){
      return {
        tone:'waiting',
        title:'⚠️ '+title,
        sub:tr('待审批'+(waiting>1?' ('+waiting+')':'')+' · 点击跳转到会话','Approval needed · Click to open')
      };
    }
    if(statusStr==='error'||statusStr==='interrupted'){
      return {
        tone:'error',
        title:'❗ '+title,
        sub:detail||(tr('需要查看 · 点击进入会话','Needs attention · Click to open'))
      };
    }
    if(statusStr==='working'||statusStr==='running'||active>0){
      return {
        tone:'working',
        title:'⚡ '+title,
        sub:detail||tr('已运行命令 · 正在执行中…','Running commands…')
      };
    }
    if(statusStr==='thinking'){
      return {
        tone:'thinking',
        title:'💭 '+title,
        sub:detail||tr('正在思考回复 · 点击进入会话','Thinking… · Click to open')
      };
    }
    if(statusStr==='queued'||tasks>0){
      return {
        tone:'working',
        title:'⏳ '+title,
        sub:detail||tr('任务排队中 · 点击进入会话','Queued · Click to open')
      };
    }
    if(statusStr==='done'){
      return {
        tone:'done',
        title:'✅ '+title,
        sub:detail||tr('任务已完成 · 点击查看会话','Done! · Click to view')
      };
    }
    if(idleText){
      return {
        tone:'chat',
        title:title,
        sub:detail?(idleText+' · '+detail):idleText
      };
    }
    return {
      tone:'chat',
      title:title,
      sub:detail||('🔔 '+tr('随时待命 · 点击打开会话','Ready · Click to open chat'))
    };
  }
  function applyBubbleElement(el,titleEl,subEl,info,botId){
    if(!el)return;
    if(!info||!info.title){
      el.hidden=true;
      el.dataset.botId='';
      if(titleEl)titleEl.textContent='';
      if(subEl)subEl.textContent='';
      return;
    }
    el.hidden=false;
    el.dataset.tone=info.tone||'chat';
    el.dataset.botId=botId||'';
    if(titleEl&&subEl){
      titleEl.textContent=info.title;
      subEl.textContent=info.sub||'';
    }else{
      el.textContent=info.title+(info.sub?' · '+info.sub:'');
    }
  }
  function renderReminders(idleA,idleB,badgeText){
    if(!view||!view.bot){
      applyBubbleElement($('pet-bubble-primary'),$('pet-bubble-title'),$('pet-bubble-sub'),null,'');
      applyBubbleElement($('pet-bubble-secondary'),$('pet-bubble-secondary-title'),$('pet-bubble-secondary-sub'),null,'');
      if($('pet-interact-badge'))$('pet-interact-badge').hidden=true;
      return;
    }
    var pStatus=view.presence&&typeof view.presence.status==='string'?view.presence.status:'idle';
    var b1=botStatusBubble(view.bot,pStatus,view.activity,idleA);
    applyBubbleElement($('pet-bubble-primary'),$('pet-bubble-title'),$('pet-bubble-sub'),b1,view.bot.id);
    var second=view.secondaryBot&&view.secondaryBot.id&&!view.separateWindows?view.secondaryBot:null;
    if(second){
      var sStatus=typeof second.status==='string'?second.status:'idle';
      var b2=botStatusBubble(second,sStatus,second.activity,idleB);
      applyBubbleElement($('pet-bubble-secondary'),$('pet-bubble-secondary-title'),$('pet-bubble-secondary-sub'),b2,second.id);
    }else{
      applyBubbleElement($('pet-bubble-secondary'),$('pet-bubble-secondary-title'),$('pet-bubble-secondary-sub'),null,'');
    }
    var badgeEl=$('pet-interact-badge');
    if(badgeEl){
      var partnerNearby=Boolean(second||(view.partner&&view.partner.nearby));
      var effectiveBadge=badgeText||(pStatus==='waiting'?'!':pStatus==='working'||pStatus==='running'?'⚡':pStatus==='done'?'✨':'');
      if(partnerNearby&&effectiveBadge){
        badgeEl.hidden=false;
        badgeEl.textContent=effectiveBadge;
        if(view.partner){
          badgeEl.style.left=view.partner.side==='left'?'6px':'68px';
        }else{
          badgeEl.style.left='72px';
        }
      }else{
        badgeEl.hidden=true;
      }
    }
  }
  function requestExpansion(expanded,manual){
    if(manual)setManualExpanded(expanded);
    if(!api||typeof api.expand!=='function'){
      showError(tr('主窗口尚未提供展开操作。','The main window does not support expanding the companion yet.'));
      return;
    }
    if(expandBusy){queuedExpansion=expanded;return;}
    if(view&&view.layout&&view.layout.expanded===expanded)return;
    expandBusy=true;
    queuedExpansion=null;
    Promise.resolve().then(function(){return api.expand(expanded);}).then(function(next){
      if(!next||!next.layout||typeof next.layout.expanded!=='boolean')throw new Error('missing companion layout state');
      clearError();render(next);
    }).catch(function(){
      showError(tr('无法调整桌宠大小，请稍后重试。','Could not resize the companion. Try again shortly.'));
    }).finally(function(){
      expandBusy=false;
      var queued=queuedExpansion;
      queuedExpansion=null;
      if(queued!==null&&view&&(!view.layout||view.layout.expanded!==queued))requestExpansion(queued,false);
    });
  }
  function performStateAction(name,arg){
    if(!api||typeof api[name]!=='function'){
      showError(tr('主窗口暂未接通此操作，请重试。','This action is not connected to the main window yet.'));
      return Promise.resolve();
    }
    clearError();
    return Promise.resolve().then(function(){return api[name](arg);}).then(function(next){
      if(!next||!next.layout)throw new Error('missing companion layout state');
      render(next);
      clearError();
      return next;
    }).catch(function(){
      showError(tr('操作未完成，请稍后重试。','The action failed. Try again shortly.'));
    });
  }
  function performAction(name,arg){
    if(!api||typeof api[name]!=='function'){
      showError(tr('主窗口暂时无法连接，请重试。','The main window is unavailable. Try again.'));
      return Promise.resolve();
    }
    clearError();
    return Promise.resolve().then(function(){return api[name](arg);}).catch(function(){
      showError(tr('主窗口暂时无法连接，请重试。','The main window is unavailable. Try again.'));
    });
  }
  function focusWithin(){return panel.contains(document.activeElement);}
  function maybeCollapse(){
    window.setTimeout(function(){
      if(!hovered&&!focusWithin()&&manualExpanded!==true)requestExpansion(false,false);
    },0);
  }
  var dragState=null,suppressClickUntil=0;
  function bindPetTouchInteractions(touchEl,holderEl,getTargetBot,partnerTouchEl,partnerHolderEl){
    if(!touchEl)return;
    touchEl.addEventListener('pointerdown',function(e){
      if(e.button!==0||!e.isPrimary)return;
      dragState={id:e.pointerId,x:e.screenX,y:e.screenY,moved:false};
      try{this.setPointerCapture(e.pointerId);}catch(_){}
    });
    touchEl.addEventListener('click',function(){
      var targetBot=getTargetBot();
      if(Date.now()<suppressClickUntil||!view||!targetBot||Date.now()-lastTouch<300)return;
      var status=view.presence&&view.presence.status;
      var waitingCount=view.activity&&isCount(view.activity.waitingCount)?view.activity.waitingCount:0;
      if(status==='waiting'||status==='error'||status==='interrupted'||waitingCount>0)return;
      lastTouch=Date.now();
      var r=window.OpenBotCompanion.react('pet',count++);
      reactionUntil=Date.now()+r.ttl;
      $('pet-speech').textContent=r.text;
      touchEl.dataset.pose='pet';
      if(window.OpenBotAvatars&&holderEl)window.OpenBotAvatars.setExpression(holderEl.querySelector('.ob-avatar'),'pet');
      if(partnerTouchEl&&partnerHolderEl&&!partnerTouchEl.hidden){
        partnerTouchEl.dataset.pose='done';
        if(window.OpenBotAvatars)window.OpenBotAvatars.setExpression(partnerHolderEl.querySelector('.ob-avatar'),'done');
      }
      var isPrimaryTouch=touchEl.id==='pet-touch';
      renderReminders(isPrimaryTouch?'♥ '+r.text:tr('👏 好耶！一起加油~','👏 Yay! Let’s go~'),!isPrimaryTouch?'♥ '+r.text:tr('👏 贴贴！元气满满~','👏 Nuzzle! Full of energy~'),'♥');
      clearTimeout(reactionTimer);
      reactionTimer=setTimeout(function(){render();},r.ttl+10);
    });
    touchEl.addEventListener('pointermove',function(e){
      if(dragState&&e.pointerId===dragState.id){
        var dx=Math.round(e.screenX-dragState.x),dy=Math.round(e.screenY-dragState.y);
        if(dragState.moved||Math.hypot(dx,dy)>=4){
          if(!dragState.moved&&manualExpanded!==true&&view&&view.layout&&view.layout.expanded===true)requestExpansion(false,false);
          dragState.moved=true;dragState.x=e.screenX;dragState.y=e.screenY;
          if(api&&typeof api.move==='function')api.move(dx,dy);
        }
        return;
      }
      if(!view||view.mode!=='lively'||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
      var r=this.getBoundingClientRect();
      this.style.setProperty('--ob-look-x',(Math.max(-1,Math.min(1,(e.clientX-r.left-r.width/2)/(r.width/2)))*.8)+'px');
      this.style.setProperty('--ob-look-y',(Math.max(-1,Math.min(1,(e.clientY-r.top-r.height/2)/(r.height/2)))*.6)+'px');
    });
    touchEl.addEventListener('pointerup',finishDrag);
    touchEl.addEventListener('pointercancel',finishDrag);
    touchEl.addEventListener('pointerleave',function(){this.style.removeProperty('--ob-look-x');this.style.removeProperty('--ob-look-y');});
    touchEl.addEventListener('dblclick',function(){
      if(Date.now()<suppressClickUntil)return;
      var targetBot=getTargetBot();
      performAction('open',targetBot&&targetBot.id);
    });
    touchEl.addEventListener('pointerenter',function(e){
      if(e.pointerType==='touch'||dragState)return;
      hovered=true;
      clearTimeout(hoverReleaseTimer);
      hoverReleaseTimer=null;
    });
  }
  function finishDrag(e){
    if(!dragState||e.pointerId!==dragState.id)return;
    var wasMoved=dragState.moved;
    if(wasMoved){
      suppressClickUntil=Date.now()+250;
      if(api&&typeof api.move==='function')api.move(0,0,true);
    }
    dragState=null;
  }
  bindPetTouchInteractions($('pet-touch'),$('pet-avatar'),function(){return view&&view.bot;},$('pet-touch-secondary'),$('pet-avatar-secondary'));
  bindPetTouchInteractions($('pet-touch-secondary'),$('pet-avatar-secondary'),function(){return view&&view.secondaryBot;},$('pet-touch'),$('pet-avatar'));
  if($('pet-bubble-primary')){
    $('pet-bubble-primary').addEventListener('click',function(e){
      e.stopPropagation();
      var targetId=this.dataset.botId||(view&&view.bot&&view.bot.id);
      performAction('open',targetId);
    });
  }
  if($('pet-bubble-secondary')){
    $('pet-bubble-secondary').addEventListener('click',function(e){
      e.stopPropagation();
      var targetId=this.dataset.botId||(view&&view.secondaryBot&&view.secondaryBot.id);
      performAction('open',targetId);
    });
  }
  $('pet-details-toggle').addEventListener('click',function(){
    var next=!(view&&view.layout&&view.layout.expanded===true);
    requestExpansion(next,true);
  });
  panel.addEventListener('pointerenter',function(e){
    if(e.pointerType==='touch'||dragState)return;
    hovered=true;
    clearTimeout(hoverReleaseTimer);
    hoverReleaseTimer=null;
  });
  panel.addEventListener('pointerleave',function(e){
    if(e.pointerType==='touch')return;
    hovered=false;
    scheduleManualRelease();
    maybeCollapse();
  });
  panel.addEventListener('focusin',function(e){
    if(e.target===moreToggle||e.target===$('pet-touch')||e.target===$('pet-touch-secondary'))return;
    if(manualExpanded!==false)requestExpansion(true,false);
  });
  panel.addEventListener('focusout',maybeCollapse);
  more.addEventListener('toggle',function(){
    if(more.open){requestExpansion(true,false);return;}
    if(manualExpanded===false)requestExpansion(false,false);
    else maybeCollapse();
  });
  panel.querySelectorAll('[data-dock-edge]').forEach(function(button){
    button.addEventListener('click',function(){
      var edge=button.getAttribute('data-dock-edge');
      if(validEdges.indexOf(edge)<0)return;
      performStateAction('dock',edge).then(function(){
        more.open=false;
        if(moreToggle)moreToggle.focus();
      });
    });
  });
  $('pet-open').addEventListener('click',function(){performAction('open');});
  $('pet-hide').addEventListener('click',function(){performAction('hide');});
  document.addEventListener('keydown',function(e){
    if(e.key!=='Escape')return;
    if(more.open){more.open=false;moreToggle.focus();e.preventDefault();return;}
    if(view&&view.layout&&view.layout.expanded===true){
      setManualExpanded(false);
      requestExpansion(false,false);
      $('pet-details-toggle').focus();
      e.preventDefault();
      return;
    }
    performAction('hide');
  });
  document.addEventListener('visibilitychange',function(){document.body.dataset.pageHidden=document.hidden?'true':'false';});
  var idleTick=0;
  function applyDesktopStep(holderEl,touchEl,step,stepIdx){
    if(!holderEl||!touchEl||!step)return;
    var avatarEl=holderEl.querySelector('.ob-avatar');
    if(!avatarEl)return;
    if(window.OpenBotAvatars)window.OpenBotAvatars.setExpression(avatarEl,step.expr);
    var svg=avatarEl.querySelector('svg.obf-avatar,svg.obx-avatar');
    if(svg)svg.setAttribute('data-state',step.state);
    holderEl.style.transform='translate('+(step.tx||0)+'px,'+(step.ty||0)+'px) rotate('+(step.rot||0)+'deg) scale('+(step.sx||1)+','+(step.sy||1)+')';
    touchEl.style.setProperty('--ob-look-x',(step.lx||0)+'px');
    touchEl.style.setProperty('--ob-look-y',(step.ly||0)+'px');
    Array.prototype.forEach.call(avatarEl.querySelectorAll('.obf-face-sway,.obx-face,.ob-face'),function(face){
      face.style.transformOrigin='64px 74px';
      face.style.setProperty('transform','translate('+((step.lx||0)*0.85).toFixed(2)+'px,'+((step.ly||0)*0.85).toFixed(2)+'px) rotate('+((step.rot||0)*0.4).toFixed(2)+'deg)','important');
    });
    Array.prototype.forEach.call(avatarEl.querySelectorAll('.obf-gaze,.obx-pupil'),function(pupil){
      pupil.style.setProperty('transform','translate('+((step.lx||0)*0.75).toFixed(2)+'px,'+((step.ly||0)*0.75).toFixed(2)+'px)','important');
    });
    Array.prototype.forEach.call(avatarEl.querySelectorAll('.obf-spark,.obx-spark'),function(spark){
      var hasSpark=step.expr==='done'||step.expr==='pet';
      spark.style.setProperty('display',hasSpark?'inline':'none','important');
      spark.style.setProperty('opacity',hasSpark?'1':'0','important');
      spark.style.transformBox='fill-box';
      spark.style.transformOrigin='center';
      spark.style.setProperty('transform',hasSpark?'scale(1.18) rotate('+((stepIdx||0)*22)+'deg)':'scale(1)','important');
    });
  }
  var dualDesktopChoreo=[
    // 1. 散步对望 (Stroll & Look at each other)
    {a:{expr:'idle',state:'idle',tx:-6,ty:-2,rot:-5,sx:1.0,sy:1.02,lx:3.5,ly:-0.5},b:{expr:'idle',state:'idle',tx:6,ty:-2,rot:5,sx:1.0,sy:1.02,lx:-3.5,ly:-0.5},chatA:'👀 盯紧任务中…',chatB:'✨ 随时待命~',badge:''},
    // 2. 歪头好奇对聊 (Curious head tilt & O mouth chatting)
    {a:{expr:'waiting',state:'peeking',tx:3,ty:-3,rot:9,sx:0.99,sy:1.02,lx:4.5,ly:-1.5},b:{expr:'waiting',state:'peeking',tx:-3,ty:-3,rot:-9,sx:0.99,sy:1.02,lx:-4.5,ly:-1.5},chatA:'💬 嘿，今天任务顺利吗？',chatB:'♪ 包在我身上！双击聊',badge:'💬'},
    // 3. 靠近贴贴击掌欢跳 (Hop together & Nuzzle High-Five!)
    {a:{expr:'done',state:'done',tx:13,ty:-11,rot:10,sx:0.95,sy:1.06,lx:2.5,ly:-2.5},b:{expr:'done',state:'done',tx:-13,ty:-11,rot:-10,sx:0.95,sy:1.06,lx:-2.5,ly:-2.5},chatA:'♥ 贴贴充能！',chatB:'♥ 元气满满！',badge:'♥'},
    // 4. 贴贴摇摆撒娇 (Affectionate wiggle & high-five)
    {a:{expr:'pet',state:'done',tx:9,ty:-6,rot:-6,sx:1.03,sy:0.98,lx:2.0,ly:-1.5},b:{expr:'pet',state:'done',tx:-9,ty:-6,rot:6,sx:1.03,sy:0.98,lx:-2.0,ly:-1.5},chatA:'✨ 击掌！效率翻倍',chatB:'✨ 双宠陪你写代码',badge:'✨'},
    // 5. 跷跷板交替跳 A高B蹲 (Seesaw Dance A up, B down)
    {a:{expr:'done',state:'done',tx:-2,ty:-13,rot:-8,sx:0.93,sy:1.08,lx:1.5,ly:-3.0},b:{expr:'waiting',state:'peeking',tx:2,ty:3,rot:5,sx:1.06,sy:0.93,lx:-3.0,ly:-3.5},chatA:'🎵 我跳高高！',chatB:'👏 哇，好厉害！',badge:'♪'},
    // 6. 跷跷板交替跳 B高A蹲 (Seesaw Dance B up, A down)
    {a:{expr:'waiting',state:'peeking',tx:-2,ty:3,rot:-5,sx:1.06,sy:0.93,lx:3.0,ly:-3.5},b:{expr:'done',state:'done',tx:2,ty:-13,rot:8,sx:0.93,sy:1.08,lx:-1.5,ly:-3.0},chatA:'👏 换你跳啦！',chatB:'🎵 芜湖起飞~',badge:'♪'},
    // 7. 你追我赶溜达 (Playful Tag / Chase)
    {a:{expr:'done',state:'done',tx:11,ty:-5,rot:8,sx:0.98,sy:1.03,lx:4.5,ly:-1.0},b:{expr:'waiting',state:'peeking',tx:12,ty:-9,rot:9,sx:0.96,sy:1.05,lx:-4.0,ly:-2.0},chatA:'🏃 来追你啦~',chatB:'🐾 哈哈追不上我！',badge:'⚡'},
    // 8. 同步开心跳 + 状态提醒 (Synchronized Jump & Status Reminder)
    {a:{expr:'done',state:'done',tx:0,ty:-9,rot:4,sx:0.96,sy:1.05,lx:0,ly:-2.0},b:{expr:'done',state:'done',tx:0,ty:-9,rot:-4,sx:0.96,sy:1.05,lx:0,ly:-2.0},chatA:'',chatB:'',badge:'✨'},
    // 9. 轻盈落地呼吸 (Soft landing)
    {a:{expr:'idle',state:'idle',tx:0,ty:0,rot:0,sx:1.0,sy:1.0,lx:0,ly:0},b:{expr:'idle',state:'idle',tx:0,ty:0,rot:0,sx:1.0,sy:1.0,lx:0,ly:0},chatA:'🌙 安静守护中',chatB:'🔔 有消息第一时间提醒',badge:''}
  ];
  window.setInterval(function(){
    if(document.hidden||!view||!view.bot||Date.now()<reactionUntil||dragState)return;
    var mode=document.body.dataset.companionMode;
    if(mode==='quiet'||matchMedia('(prefers-reduced-motion: reduce)').matches){
      $('pet-avatar').style.transform='';
      if($('pet-avatar-secondary'))$('pet-avatar-secondary').style.transform='';
      renderReminders();
      return;
    }
    var status=view.presence&&view.presence.status||'idle';
    var frame=dualDesktopChoreo[idleTick%dualDesktopChoreo.length];
    var stepIdx=idleTick++;
    var partner=view.partner||null;
    var edge=(view.layout&&view.layout.edge)||'free';
    var isSecondarySlot=view.slot==='secondary';
    var dirToPartner=partner?(partner.side==='left'?-1:1):(isSecondarySlot?-1:1);
    if(status==='idle'){
      var baseStep=isSecondarySlot?frame.b:frame.a;
      if(partner&&partner.nearby){
        var pStatus=partner.status||'idle';
        if(pStatus==='working'||pStatus==='running'||pStatus==='thinking'){
          baseStep={expr:'done',state:'done',tx:6*dirToPartner,ty:-7*(stepIdx%2),rot:7*dirToPartner,sx:0.97,sy:1.04,lx:4.0*dirToPartner,ly:-1.5};
        }else{
          baseStep={
            expr:baseStep.expr,
            state:baseStep.state,
            tx:Math.abs(baseStep.tx||4)*dirToPartner,
            ty:baseStep.ty,
            rot:Math.abs(baseStep.rot||5)*dirToPartner,
            sx:baseStep.sx,
            sy:baseStep.sy,
            lx:Math.abs(baseStep.lx||3.5)*dirToPartner,
            ly:baseStep.ly
          };
        }
      }
      applyDesktopStep($('pet-avatar'),$('pet-touch'),baseStep,stepIdx);
    }else{
      $('pet-avatar').style.transform='';
    }
    if(!hovered&&!dragState&&edge==='free'&&api&&typeof api.move==='function'&&stepIdx%2===0){
      var roamDx=0,roamDy=0;
      if(partner){
        var socialPhase=Math.floor(stepIdx/6)%3;
        if(socialPhase===0&&partner.distance>210){
          // Social seek: stroll gently toward partner pet on the desktop
          roamDx=dirToPartner*16;
          roamDy=(isSecondarySlot?1:-1)*((stepIdx%4===0)?4:-4);
        }else if(socialPhase===2||partner.distance<150){
          // Autonomous wander apart: stroll freely to separate spots on the desktop
          roamDx=-dirToPartner*15;
          roamDy=Math.round(Math.sin(stepIdx*0.7)*6);
        }else{
          // Gentle bobbing while interacting nearby
          roamDx=Math.round(Math.cos(stepIdx*0.8)*4);
          roamDy=Math.round(Math.sin(stepIdx*0.8)*3);
        }
      }else{
        roamDx=Math.round(Math.sin(stepIdx*0.5)*14);
        roamDy=Math.round(Math.cos(stepIdx*0.35)*4);
      }
      if(roamDx!==0||roamDy!==0)api.move(roamDx,roamDy,false);
    }
    if(view.secondaryBot&&!view.separateWindows&&$('pet-touch-secondary')&&!$('pet-touch-secondary').hidden){
      var sStatus=view.secondaryBot.status||'idle';
      if(sStatus==='idle'){
        var stepB=(status==='working'||status==='running'||status==='thinking')
          ?{expr:'done',state:'done',tx:-6,ty:-7*(stepIdx%2),rot:-7,sx:0.97,sy:1.04,lx:-4.0,ly:-1.5}
          :frame.b;
        applyDesktopStep($('pet-avatar-secondary'),$('pet-touch-secondary'),stepB,stepIdx);
      }else{
        $('pet-avatar-secondary').style.transform='';
      }
    }
    var idlePrimaryText=isSecondarySlot?frame.chatB:frame.chatA;
    if(partner&&partner.nearby){
      var ps=partner.status||'idle';
      if(ps==='working'||ps==='running'||ps==='thinking'){
        idlePrimaryText=tr('👏 陪 ','👏 With ')+(partner.name||'Bot')+tr(' 一起加油~',' cheering on~');
      }
    }
    var idleBText=(status==='working'||status==='running'||status==='thinking')?tr('👏 加油！陪你一起忙~','👏 Cheering you on!'):frame.chatB;
    renderReminders(idlePrimaryText,idleBText,frame.badge);
  },1100);
  if(api&&typeof api.onUpdate==='function')api.onUpdate(render);
  if(api&&typeof api.state==='function'){
    Promise.resolve().then(function(){return api.state();}).then(render).catch(function(){
      showError(tr('无法读取桌宠状态，操作仍可重试。','Could not read companion status. You can still retry actions.'));
    });
  }else{
    showError(tr('桌宠桥接暂不可用，操作仍可重试。','The companion bridge is unavailable. Actions can be retried.'));
  }
})();
