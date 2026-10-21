(function(){
  'use strict';
  var tr=function(zh,en){return window.OpenBotI18n?window.OpenBotI18n.t(zh,en):zh;};
  if(window.OpenBotI18n)window.OpenBotI18n.localize(document);
  var api=window.openbotPet,view=null,lastStatus=null,count=0,reactionUntil=0,reactionTimer=null,lastTouch=0;
  var $=function(id){return document.getElementById(id);};
  function render(next){
    if(next)view=next;if(!view)return;
    document.body.dataset.companionMode=view.mode;
    var bot=view.bot,p=view.presence;
    var attention=['waiting','error','interrupted'].indexOf(p.status)>=0;
    if(p.status!==lastStatus && attention){reactionUntil=0;clearTimeout(reactionTimer);}
    lastStatus=p.status;document.body.dataset.presence=p.status;
    $('pet-open').textContent=p.status==='waiting'?tr("去处理审批", "Review Approval"):p.status==='done'?tr("看看结果", "View Results"):p.status==='error'||p.status==='interrupted'?tr("查看原因", "View Details"):tr("回到聊天", "Back to Chat");
    $('pet-name').textContent=bot?bot.name:'OpenBot';
    $('pet-name').title=(bot?bot.name+' · ':'')+tr("拖动这里移动伙伴", "Drag here to move your companion");
    var avatar=bot?[bot.id,bot.avatar,bot.color].join(':'):'';
    if($('pet-avatar').dataset.key!==avatar){$('pet-avatar').dataset.key=avatar;$('pet-avatar').innerHTML=bot?window.OpenBotAvatars.markup(bot.avatar,bot.color,{size:'companion'}):'';reactionUntil=0;}
    $('pet-touch').disabled=!bot;
    $('pet-touch').setAttribute('aria-label',bot?tr("摸摸", "Pet ")+bot.name:tr("先创建一个机器人", "Create a Bot first"));
    $('pet-status').textContent=(({idle:tr('待命','Ready'),running:tr('执行中','Working'),queued:tr('排队中','Queued'),thinking:tr('思考中','Thinking'),working:tr('工作中','Working'),waiting:tr('待审批','Needs approval'),done:tr('已完成','Done'),error:tr('出错','Error'),interrupted:tr('已中断','Interrupted')})[p.status] || p.label || '')+(p.activeCount>1?' · '+p.activeCount+tr(" 项", " active"):'');
    if(Date.now()>=reactionUntil){$('pet-speech').textContent=bot?window.OpenBotCompanion.line(p.status,view.mode):tr("先到 OpenBot 里认识一个伙伴吧。", "Create a Bot in OpenBot to meet your companion.");$('pet-touch').dataset.pose=p.status;}
    window.OpenBotAvatars.setExpression($('pet-avatar').querySelector('.ob-avatar'),$('pet-touch').dataset.pose);
  }
  $('pet-touch').addEventListener('click',function(){
    if(!view||!view.bot||Date.now()-lastTouch<300)return;lastTouch=Date.now();
    var r=window.OpenBotCompanion.react('pet',count++);reactionUntil=Date.now()+r.ttl;
    $('pet-speech').textContent=r.text;$('pet-touch').dataset.pose='pet';
    window.OpenBotAvatars.setExpression($('pet-avatar').querySelector('.ob-avatar'),'pet');
    clearTimeout(reactionTimer);reactionTimer=setTimeout(function(){render();},r.ttl+10);
  });
  $('pet-touch').addEventListener('pointermove',function(e){
    if(!view||view.mode==='quiet'||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    var r=this.getBoundingClientRect();this.style.setProperty('--ob-look-x',(Math.max(-1,Math.min(1,(e.clientX-r.left-r.width/2)/(r.width/2)))*.8)+'px');
    this.style.setProperty('--ob-look-y',(Math.max(-1,Math.min(1,(e.clientY-r.top-r.height/2)/(r.height/2)))*.6)+'px');
  });
  $('pet-touch').addEventListener('pointerleave',function(){this.style.removeProperty('--ob-look-x');this.style.removeProperty('--ob-look-y');});
  function act(fn){Promise.resolve().then(fn).catch(function(){ $('pet-speech').textContent=tr("暂时没连上主窗口，请稍后再试。", "Could not reach the main window. Try again shortly."); });}
  $('pet-open').addEventListener('click',function(){act(function(){return api.open();});});
  $('pet-hide').addEventListener('click',function(){act(function(){return api.hide();});});
  document.addEventListener('keydown',function(e){if(e.key==='Escape')act(function(){return api.hide();});});
  document.addEventListener('visibilitychange',function(){document.body.dataset.pageHidden=document.hidden?'true':'false';});
  api.onUpdate(render);act(function(){return api.state().then(render);});
})();
