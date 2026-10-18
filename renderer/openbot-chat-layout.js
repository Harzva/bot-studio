(function(root){
  'use strict';
  var input,observer,lastWidth=-1,frame=0;
  function resize(){
    if(!input)return;
    input.style.height='auto';
    var needed=input.scrollHeight;
    input.style.height=needed+'px';
    input.style.overflowY=needed>input.clientHeight+1?'auto':'hidden';
  }
  function schedule(){cancelAnimationFrame(frame);frame=requestAnimationFrame(resize);}
  function setFocus(value){
    document.body.dataset.chatFocus=String(value);
    var button=document.getElementById('composer-focus');
    if(button){button.setAttribute('aria-pressed',String(value));button.textContent=value?'退出专注':'专注对话';}
    schedule();
  }
  function init(){
    if(input)return;input=document.getElementById('chat-input');if(!input)return;
    var expand=document.getElementById('composer-expand'),focus=document.getElementById('composer-focus');
    input.addEventListener('input',resize);
    expand.addEventListener('click',function(){
      var value=document.body.dataset.inputExpanded!=='true';document.body.dataset.inputExpanded=String(value);
      expand.setAttribute('aria-expanded',String(value));expand.textContent=value?'收起输入':'展开输入';
      resize();input.focus({preventScroll:true});
    });
    focus.addEventListener('click',function(){
      setFocus(document.body.dataset.chatFocus!=='true');
    });
    window.addEventListener('resize',schedule);
    if(typeof ResizeObserver==='function'){
      observer=new ResizeObserver(function(entries){var width=entries[0].contentRect.width;if(Math.abs(width-lastWidth)<.5)return;lastWidth=width;schedule();});
      observer.observe(input.parentElement);
    }
    resize();
  }
  root.OpenBotChatLayout={init:init,resize:resize,exitFocus:function(){setFocus(false);}};
})(window);
