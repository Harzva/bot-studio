(function(root){
  'use strict';
  function visible(el){return !!(el && el.getClientRects().length && (!el.checkVisibility || el.checkVisibility()));}
  function settings(section,focus){
    var key=section==='model'?'model':'general';
    document.querySelectorAll('[data-settings-tab]').forEach(function(tab){
      var active=tab.dataset.settingsTab===key;
      tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden=!active;
      if(active && focus)tab.focus();
    });
    document.getElementById('set-model-actions').hidden=key!=='model';
    document.getElementById('set-auto-note').hidden=key==='model';
  }
  function taskOptions(){
    var count=document.querySelectorAll('#task-files input:checked').length;
    var named=!!document.getElementById('task-title').value.trim();
    document.getElementById('task-options-summary').textContent=[named?'已命名':'',count?count+' 个附件':''].filter(Boolean).join(' · ')||'可选';
  }
  function init(){
    var tabs=Array.from(document.querySelectorAll('[data-settings-tab]'));
    tabs.forEach(function(tab,index){
      tab.addEventListener('click',function(){settings(tab.dataset.settingsTab);});
      tab.addEventListener('keydown',function(e){
        var next=index;
        if(e.key==='ArrowRight')next=(index+1)%tabs.length;
        else if(e.key==='ArrowLeft')next=(index+tabs.length-1)%tabs.length;
        else if(e.key==='Home')next=0;
        else if(e.key==='End')next=tabs.length-1;
        else return;
        e.preventDefault();settings(tabs[next].dataset.settingsTab,true);
      });
    });
    document.getElementById('task-title').addEventListener('input',taskOptions);
    document.getElementById('task-files').addEventListener('change',taskOptions);
    document.addEventListener('keydown',function(e){
      if(e.key!=='Tab')return;
      var dialogs=Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).filter(visible);
      var dialog=dialogs[dialogs.length-1];if(!dialog)return;
      var controls=Array.from(dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], summary, [tabindex]')).filter(function(el){return el.tabIndex>=0 && visible(el);});
      if(!controls.length){e.preventDefault();return;}
      var first=controls[0],last=controls[controls.length-1],active=document.activeElement;
      if(!dialog.contains(active) || (e.shiftKey && active===first) || (!e.shiftKey && active===last)){
        e.preventDefault();(e.shiftKey?last:first).focus();
      }
    });
  }
  root.OpenBotDialogs={init:init,settings:settings,taskOptions:taskOptions};
})(window);
