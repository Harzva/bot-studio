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
    }
    panel.setAttribute('aria-label',bot?tr('桌面伙伴：','Desktop companion: ')+bot.name:tr('OpenBot 桌面伙伴','OpenBot Companion'));
    if(hovered&&manualExpanded!==false&&!expanded)requestExpansion(true,false);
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
  function performAction(name){
    if(!api||typeof api[name]!=='function'){
      showError(tr('主窗口暂时无法连接，请重试。','The main window is unavailable. Try again.'));
      return Promise.resolve();
    }
    clearError();
    return Promise.resolve().then(function(){return api[name]();}).catch(function(){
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
  $('pet-touch').addEventListener('pointerdown',function(e){
    if(e.button!==0||!e.isPrimary)return;
    dragState={id:e.pointerId,x:e.screenX,y:e.screenY,moved:false};
    try{this.setPointerCapture(e.pointerId);}catch(_){}
  });
  $('pet-touch').addEventListener('click',function(){
    if(Date.now()<suppressClickUntil||!view||!view.bot||Date.now()-lastTouch<300)return;
    var status=view.presence&&view.presence.status;
    var waitingCount=view.activity&&isCount(view.activity.waitingCount)?view.activity.waitingCount:0;
    if(status==='waiting'||status==='error'||status==='interrupted'||waitingCount>0)return;
    lastTouch=Date.now();
    var r=window.OpenBotCompanion.react('pet',count++);
    reactionUntil=Date.now()+r.ttl;
    $('pet-speech').textContent=r.text;
    $('pet-touch').dataset.pose='pet';
    if(window.OpenBotAvatars)window.OpenBotAvatars.setExpression($('pet-avatar').querySelector('.ob-avatar'),'pet');
    clearTimeout(reactionTimer);
    reactionTimer=setTimeout(function(){render();},r.ttl+10);
  });
  $('pet-touch').addEventListener('pointermove',function(e){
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
  function finishDrag(e){
    if(!dragState||e.pointerId!==dragState.id)return;
    if(dragState.moved)suppressClickUntil=Date.now()+250;
    dragState=null;
  }
  $('pet-touch').addEventListener('pointerup',finishDrag);
  $('pet-touch').addEventListener('pointercancel',finishDrag);
  $('pet-touch').addEventListener('pointerleave',function(){this.style.removeProperty('--ob-look-x');this.style.removeProperty('--ob-look-y');});
  $('pet-details-toggle').addEventListener('click',function(){
    var next=!(view&&view.layout&&view.layout.expanded===true);
    requestExpansion(next,true);
  });
  $('pet-touch').addEventListener('dblclick',function(){
    if(Date.now()<suppressClickUntil)return;
    performAction('open');
  });
  $('pet-touch').addEventListener('pointerenter',function(e){
    if(e.pointerType==='touch'||dragState)return;
    hovered=true;
    clearTimeout(hoverReleaseTimer);
    hoverReleaseTimer=null;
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
    if(e.target===moreToggle||e.target===$('pet-touch'))return;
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
  window.setInterval(function(){
    if(document.hidden||!view||!view.bot||Date.now()<reactionUntil||dragState)return;
    var mode=document.body.dataset.companionMode;
    if(mode==='quiet'||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    var status=view.presence&&view.presence.status||'idle';
    if(status!=='idle')return;
    var avatarEl=$('pet-avatar').querySelector('.ob-avatar');
    if(!avatarEl)return;
    var cycle=[
      {expr:'idle',state:'idle',lx:-3,ly:-1},
      {expr:'done',state:'done',lx:2.5,ly:-2},
      {expr:'waiting',state:'peeking',lx:3.5,ly:-1.5},
      {expr:'pet',state:'done',lx:-2.5,ly:-2},
      {expr:'idle',state:'idle',lx:0,ly:0}
    ];
    var step=cycle[idleTick++%cycle.length];
    if(window.OpenBotAvatars)window.OpenBotAvatars.setExpression(avatarEl,step.expr);
    var svg=avatarEl.querySelector('svg.obf-avatar,svg.obx-avatar');
    if(svg)svg.setAttribute('data-state',step.state);
    $('pet-touch').style.setProperty('--ob-look-x',step.lx+'px');
    $('pet-touch').style.setProperty('--ob-look-y',step.ly+'px');
  },2200);
  if(api&&typeof api.onUpdate==='function')api.onUpdate(render);
  if(api&&typeof api.state==='function'){
    Promise.resolve().then(function(){return api.state();}).then(render).catch(function(){
      showError(tr('无法读取桌宠状态，操作仍可重试。','Could not read companion status. You can still retry actions.'));
    });
  }else{
    showError(tr('桌宠桥接暂不可用，操作仍可重试。','The companion bridge is unavailable. Actions can be retried.'));
  }
})();
