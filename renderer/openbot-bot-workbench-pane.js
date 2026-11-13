(function(global){
  'use strict';
  function mount(options){
    var root=options.root,bridge=options.bridge,tr=options.tr;
    var current=null, visible=false, generation=0, report='', busy=false;
    function element(tag,text){
      var n=document.createElement(tag); if(text!==undefined)n.textContent=text; return n;
    }
    function button(text,id,action){
      var b=element('button',text); b.type='button'; b.className='btn'; b.id=id; b.addEventListener('click',action); return b;
    }
    var workflows=element('section'), skills=element('section'), files=element('section');
    var status=element('p',''), output=element('pre',''), skillList=element('ul');
    status.setAttribute('role','status');
    status.className='cfg-note'; output.className='bot-workbench-output'; output.hidden=true;
    var summarize=button(tr('生成工作摘要','Generate work summary'),'workbench-generate-summary',async function(){
      if(!current||!visible||busy||typeof bridge?.botWorkbenchSummary!=='function')return;
      var id=current.id, epoch=generation; busy=true; summarize.setAttribute('aria-disabled','true'); status.textContent='';
      try{
        var result=await bridge.botWorkbenchSummary(id);
        if(!visible||epoch!==generation||current?.id!==id)return;
        if(result?.ok!==true||result.result?.bot?.id!==id||typeof result.result?.markdown!=='string')throw new Error();
        report=result.result.markdown; output.textContent=report; output.hidden=false; copy.hidden=false;
        status.textContent=tr('已生成工作摘要。','Work summary ready.');
      }catch(_){
        if(visible&&epoch===generation)status.textContent=tr('无法生成工作摘要，请重试。','Could not generate the summary. Try again.');
      }finally{
        if(epoch===generation){busy=false;summarize.setAttribute('aria-disabled','false');}
      }
    });
    var copy=button(tr('复制摘要','Copy summary'),'workbench-copy-summary',async function(){
      if(!report||!visible)return;
      var epoch=generation;
      try{
        await navigator.clipboard.writeText(report);
        if(epoch===generation)status.textContent=tr('已复制摘要。','Summary copied.');
      }catch(_){
        if(epoch===generation)status.textContent=tr('复制不可用，可手动选取摘要。','Clipboard unavailable. You can select the summary text.');
      }
    });
    copy.hidden=true;
    var modeText=element('p',''), revoke=button(tr('恢复问我','Return to Ask me'),'workbench-revoke-observe',async function(){
      if(!current||!visible||!grant)return;
      var id=current.id, epoch=generation, previous=grant.id;
      revoke.disabled=true;
      try{
        var result=await bridge.workstationObservationMode({botId:id,mode:'ask',expectedGrantId:previous});
        if(epoch!==generation||!visible)return;
        if(result?.ok!==true||result.botId!==id)throw new Error();
        showMode(null); status.textContent=tr('已撤销工作站观察授权。','Workstation observation authorization revoked.');
      }catch(_){
        if(epoch===generation){status.textContent=tr('授权未更新，请重新打开工作台核对。','Authorization was not changed. Reopen the workbench to check.');revoke.disabled=false;}
      }
    });
    var permission=element('section'), grant=null;
    modeText.className='cfg-note';
    function showMode(next){
      grant=next||null; revoke.hidden=!grant; revoke.disabled=false;
      modeText.textContent=grant
        ? (grant.mode==='autonomous'?tr('范围内自主','Autonomous within scope'):tr('Auto · HarvisBrain','Auto · HarvisBrain'))+' · '+grant.window+' · '+new Date(grant.expiresAt).toLocaleTimeString()
        : tr('问我。可从只读观察审批卡授予指定窗口 30 分钟。','Ask me. Grant 30 minutes for a specific window from its observation request.');
    }
    permission.append(element('h3',tr('工作站观察权限','Workstation observation')),modeText,revoke);
    workflows.append(element('h3',tr('工作流','Workflows')),summarize,copy,output);
    skills.append(element('h3',tr('技能卡','Skill cards')),skillList,button(tr('管理技能','Manage skills'),'workbench-manage-skills',options.openSkills));
    files.append(element('h3',tr('资料','Resources')),button(tr('查看文件','View files'),'workbench-view-files',options.openFiles));
    root.append(workflows,skills,files,permission,status);
    function refresh(bot,isVisible){
      var changed=current?.id!==bot?.id||visible!==!!isVisible;
      current=bot;visible=!!isVisible;root.hidden=!visible;
      if(changed){
        generation++;report='';busy=false;grant=null;status.textContent='';output.textContent='';output.hidden=true;copy.hidden=true;
        summarize.setAttribute('aria-disabled','false');
      }
      if(!visible||!bot)return;
      summarize.disabled=typeof bridge?.botWorkbenchSummary!=='function';
      skillList.replaceChildren();
      var list=Array.isArray(bot.skills)?bot.skills.filter(x=>typeof x?.name==='string'):[];
      if(!list.length)skillList.append(element('li',tr('尚无技能卡','No skill cards yet')));
      list.slice(0,8).forEach(function(skill){skillList.append(element('li',skill.name));});
      if(list.length>8)skillList.append(element('li',tr('在技能管理中查看其余项目','See the rest in Manage skills')));
      permission.hidden=bot.executionLocation!=='node'||typeof bridge?.workstationObservationMode!=='function';
      if(changed&&!permission.hidden){
        showMode(null);var epoch=generation;
        bridge.workstationObservationMode({botId:bot.id}).then(function(r){
          if(epoch!==generation||!visible)return;
          if(r?.ok===true&&r.botId===bot.id)showMode(r.grant);
          else modeText.textContent=tr('无法核对授权状态。','Could not verify authorization.');
        }).catch(function(){if(epoch===generation)modeText.textContent=tr('无法核对授权状态。','Could not verify authorization.');});
      }
    }
    return {render:refresh,destroy:function(){generation++;visible=false;root.replaceChildren();}};
  }
  global.OpenBotBotWorkbenchPane=Object.freeze({mount:mount});
})(window);
