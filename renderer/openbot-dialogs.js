(function(root){
  'use strict';
  function tr(zh,en){return root.OpenBotI18n?root.OpenBotI18n.t(zh,en):zh;}
  var settingsSection='general';
  var settingsTitles={general:tr('常规',"General"),model:tr('模型接入',"API connection"),apps:tr('应用连接',"App connections"),data:tr('数据与同步',"Data and sync")};
  var sectionKeywords={general:'general appearance theme language preferences chat',model:'model models api provider connection',apps:'apps app application applications connections',data:'data sync storage spaces memory import export'};
  function visible(el){return !!(el && el.getClientRects().length && (!el.checkVisibility || el.checkVisibility()));}
  function settings(section,focus){
    var key=Object.prototype.hasOwnProperty.call(settingsTitles,section)?section:'general';
    var changed=key!==settingsSection;settingsSection=key;
    document.getElementById('set-search').value='';
    document.getElementById('set-search-results').hidden=true;
    document.getElementById('set-page-title').textContent=settingsTitles[key];
    document.querySelectorAll('[data-settings-tab]').forEach(function(tab){
      var active=tab.dataset.settingsTab===key;
      tab.setAttribute('aria-selected',String(active));tab.tabIndex=active?0:-1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden=!active;
      if(active && focus)tab.focus();
    });
    document.getElementById('set-model-actions').hidden=key!=='model';
    document.getElementById('set-auto-note').hidden=key!=='general';
    document.getElementById('set-footer').hidden=key!=='model';
    if(changed)document.querySelector('.settings-panels').scrollTop=0;
  }
  function searchSettings(){
    var input=document.getElementById('set-search'),query=input.value.trim().toLocaleLowerCase();
    if(!query){settings(settingsSection);return;}
    document.getElementById('set-page-title').textContent=tr('搜索结果',"Search results");
    document.querySelectorAll('.settings-panel').forEach(function(panel){panel.hidden=true;});
    document.getElementById('set-footer').hidden=true;
    var results=document.getElementById('set-search-results'),list=document.getElementById('set-search-list');
    results.hidden=false;list.replaceChildren();
    document.querySelectorAll('[data-setting]').forEach(function(row){
      var section=row.closest('.settings-panel').id.replace('set-panel-','');
      var title=row.querySelector('.setting-copy > label,.setting-label,.preference-switch-title,.apps-name,.apps-card-name,.cfg-title,h3');
      var displayName=title?title.textContent.trim():(row.getAttribute('aria-label')||row.dataset.setting);
      var bilingualTitles=Array.from(row.querySelectorAll('[data-i18n-zh],[data-i18n-en]')).map(function(node){return (node.dataset.i18nZh||'')+' '+(node.dataset.i18nEn||'');}).join(' ');
      var text=[row.dataset.setting,row.dataset.settingKeywords||'',row.textContent,displayName,bilingualTitles,settingsTitles[section],sectionKeywords[section]].join(' ').toLocaleLowerCase();
      if(!query.split(/\s+/).every(function(term){return text.indexOf(term)>=0;}))return;
      var button=document.createElement('button');button.type='button';button.className='settings-search-result';
      var label=document.createElement('span');label.textContent=displayName;
      var category=document.createElement('span');category.className='settings-result-category';category.textContent=settingsTitles[section];
      button.append(label,category);
      button.addEventListener('click',function(){
        settings(section);
        row.scrollIntoView({block:'center'});
        var control=document.getElementById(row.dataset.settingControl);
        if(control && !control.disabled)control.focus({preventScroll:true});
        else {row.tabIndex=-1;row.focus({preventScroll:true});}
      });
      list.appendChild(button);
    });
    var count=list.children.length;list.hidden=!count;
    document.getElementById('set-search-status').textContent=count?tr('找到 ',"Found ")+count+tr(' 项设置',count===1?' setting':' settings'):tr('没有找到相关设置，试试“聊天”“模型”或“宠物”。',"No settings found. Try “chat”, “model”, or “pet”.");
    document.querySelector('.settings-panels').scrollTop=0;
  }
  function taskOptions(){
    var count=document.querySelectorAll('#task-files input:checked').length;
    var named=!!document.getElementById('task-title').value.trim();
    document.getElementById('task-options-summary').textContent=[named?tr('已命名',"Named"):'',count?count+tr(' 个附件',count===1?' attachment':' attachments'):''].filter(Boolean).join(' · ')||tr('可选',"Optional");
  }
  function init(){
    document.querySelectorAll('[data-settings-icon]').forEach(function(el){el.innerHTML=root.OpenBotIcons.svg(el.dataset.settingsIcon);});
    var compact=root.matchMedia('(max-width:680px)');
    function orientSettings(){document.querySelector('.settings-tabs').setAttribute('aria-orientation',compact.matches?'horizontal':'vertical');}
    orientSettings();compact.addEventListener('change',orientSettings);
    var search=document.getElementById('set-search');
    search.addEventListener('input',searchSettings);
    search.addEventListener('keydown',function(e){
      if(e.key==='Escape' && search.value){e.preventDefault();e.stopPropagation();settings(settingsSection);search.focus();}
      else if(e.key==='ArrowDown' && search.value){var first=document.querySelector('#set-search-list button');if(first){e.preventDefault();first.focus();}}
    });
    var tabs=Array.from(document.querySelectorAll('[data-settings-tab]'));
    tabs.forEach(function(tab,index){
      tab.addEventListener('click',function(){settings(tab.dataset.settingsTab);});
      tab.addEventListener('keydown',function(e){
        var next=index;
        if(e.key==='ArrowRight'||e.key==='ArrowDown')next=(index+1)%tabs.length;
        else if(e.key==='ArrowLeft'||e.key==='ArrowUp')next=(index+tabs.length-1)%tabs.length;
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
