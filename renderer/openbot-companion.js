(function(root, factory){
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OpenBotCompanion = api;
})(typeof window === 'object' ? window : this, function(){
  'use strict';
  var modes = {quiet:'安静',natural:'自然',lively:'活泼'};
  var lines = {
    idle:['我在，慢慢来。','偷偷探个头，看看你需不需要帮忙。'],
    queued:['任务还在排队，轮到它就会开始。','在队伍里啦，先伸个懒腰等一等。'],
    thinking:['让我理一理思路。','脑袋正在转，先把思路理顺。'],
    working:['正在处理，你可以先忙别的。','小工位开工了，有结果会在这里显示。'],
    waiting:['这里需要你批准，先停一下。','探头等你：这一步需要你点头。'],
    done:['这一轮完成了，可以看看结果。','这一轮收工！来看看结果吧。'],
    error:['这一步没完成，先看看原因。','碰到一块小石头，先看原因再决定下一步。'],
    interrupted:['上次的工作中断了，尚未继续执行。','先在这里停住了，等你决定接下来怎么走。']
  };
  function normalizeMode(value){ return Object.prototype.hasOwnProperty.call(modes,value) ? value : 'natural'; }
  function line(status, mode){ var pair=lines[status] || lines.idle; return pair[normalizeMode(mode)==='lively'?1:0]; }
  function react(action, index){
    var pets=['被发现了，我刚刚在偷偷看你。','收到摸摸，精神加一点。','好啦，换我陪你一会儿。'];
    if (action==='pet') return {text:pets[(Math.abs(index || 0)) % pets.length],pose:'pet',ttl:3200};
    if (action==='hello') return {text:'在呢。今天想先做一件什么小事？',pose:'wave',ttl:4200};
    if (action==='rest') return {text:'肩膀松一松，喝口水。事情可以一步一步来。',pose:'rest',ttl:5000};
    if (action==='celebrate') return {text:'愿意迈出一小步，也值得给自己一点掌声。',pose:'cheer',ttl:4200};
    return null;
  }
  function escape(value){return String(value == null?'':value).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  function options(mode){
    mode=normalizeMode(mode);
    return '<div class="ob-companion-modes" role="group" aria-label="陪伴方式">'+Object.keys(modes).map(function(key){return '<button type="button" data-companion-mode="'+key+'" aria-pressed="'+(key===mode)+'">'+modes[key]+'</button>';}).join('')+'</div>';
  }
  function panel(bot,presence,avatar,mode,reaction,desktop){
    if(!bot)return '<div class="org-empty">新建一个机器人，就能认识你的伙伴。</div>';
    var needsAttention=['waiting','error','interrupted'].indexOf(presence.status)>=0;
    if(needsAttention)reaction=null;
    var text=reaction?reaction.text:line(presence.status,mode);
    desktop=desktop||{};
    return '<section class="ob-companion" aria-label="'+escape(bot.name)+'的伙伴模式">'
      +'<div class="ob-companion-heading"><h4>'+escape(bot.name)+'</h4>'+options(mode)+'</div>'
      +'<div class="ob-companion-stage" data-pose="'+escape(reaction?reaction.pose:presence.status)+'">'
      +'<button class="ob-companion-pet" type="button" data-companion-action="pet" aria-label="摸摸'+escape(bot.name)+'"><span class="ob-companion-face">'+avatar(bot,reaction?reaction.pose:presence.status)+'</span></button>'
      +'<span class="ob-companion-ground" aria-hidden="true"></span></div>'
      +'<p class="ob-companion-speech" aria-live="polite">'+escape(text)+'</p>'
      +'<p class="ob-companion-truth">'+escape(presence.label)+(presence.activeCount?' · '+presence.activeCount+' 项进行中':'')+'</p>'
      +'<div class="ob-companion-actions"><button type="button" data-companion-action="hello">打个招呼</button><button type="button" data-companion-action="rest">歇一下</button><button type="button" data-companion-action="celebrate">给自己鼓个掌</button></div>'
      +'<div class="ob-companion-next"><button type="button" class="btn primary" data-companion-action="chat">去聊天</button><button type="button" class="btn" data-companion-action="unstick">帮我理理思路</button><button type="button" class="btn" data-companion-action="desktop" aria-pressed="'+!!desktop.enabled+'"'+(desktop.busy?' disabled':'')+'>'+(desktop.busy?'正在切换…':desktop.enabled?'收起桌面伙伴':'放到桌面')+'</button></div>'
      +'<p class="ob-companion-note">点击角色试试。这里的小互动在本地完成，不会发送消息或执行任务。</p></section>';
  }
  function bar(bot,presence,avatar,mode){
    if(!bot || normalizeMode(mode)==='quiet')return '';
    return '<button type="button" class="ob-companion-open" data-presence="'+escape(presence.status)+'" data-companion-action="open" aria-label="打开'+escape(bot.name)+'的伙伴模式">'+avatar(bot,presence.status)+'<span class="ob-companion-bar-copy"><span>'+escape(line(presence.status,mode))+'</span><span class="ob-companion-bar-status">'+escape(presence.label)+' · 点击和我互动</span></span></button>';
  }
  return {modes:modes,normalizeMode:normalizeMode,line:line,react:react,panel:panel,bar:bar};
});
