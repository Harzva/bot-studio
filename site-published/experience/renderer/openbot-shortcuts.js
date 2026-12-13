(function(global){
  'use strict';
  function mount(options){
    var root=options.root,bridge=options.bridge,tr=options.tr||function(zh){return zh;},toast=options.toast||function(){};
    var openFeature=typeof options.openFeature==='function'?options.openFeature:null;
    var bot=null,ownerStamp,scopeKey='',generation=0,revision=-1,requestedRevision=-1,items=[],features=[];
    var disposed=false,busy=false,loading=false,acting=false,loadSequence=0,restoreKey=null,pendingFocus=null;
    function node(tag,text,cls){var el=document.createElement(tag);if(text!==undefined)el.textContent=text;if(cls)el.className=cls;return el;}
    function button(text,key,action){var el=node('button',text);el.type='button';el.dataset.shortcutKey=key;el.addEventListener('click',action);return el;}
    var heading=node('div',undefined,'bot-shortcut-heading');
    var title=node('h3',tr('固定快捷方式','Pinned shortcuts'));
    var controls=node('div',undefined,'bot-shortcut-controls');
    var addFile=button(tr('+ 文件','+ File'),'add-file',function(){invoke('addBotShortcutFiles',{},'add-file');});
    var addUrl=button(tr('+ 网页','+ Web link'),'add-url',function(){showForm('url',null,'add-url');});
    var addFeature=button(tr('+ 功能','+ Feature'),'add-feature',function(){showForm('feature',null,'add-feature');});
    var formId=(root.id||'bot-shortcuts')+'-edit';
    addUrl.setAttribute('aria-controls',formId);
    addUrl.setAttribute('aria-expanded','false');
    addFeature.setAttribute('aria-controls',formId);
    addFeature.setAttribute('aria-expanded','false');
    addFeature.hidden=true;
    controls.append(addFile,addUrl,addFeature);heading.append(title,controls);
    var list=node('ul',undefined,'bot-shortcut-list'),formRoot=node('div',undefined,'bot-shortcut-form-root');
    formRoot.id=formId;
    var expanded=false, more=button(tr('全部快捷方式','All shortcuts'),'all',function(){
      expanded=!expanded;draw();
    });
    more.className='bot-shortcut-action';
    more.setAttribute('aria-expanded','false');
    var status=node('p','', 'bot-shortcut-status');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
    root.classList.add('bot-shortcuts');root.append(heading,list,more,formRoot,status);
    function isCurrent(id,gen){return !disposed&&bot&&bot.id===id&&generation===gen;}
    function syncControls(){
      busy=loading||acting;
      root.setAttribute('aria-busy',String(busy));
      var blocked=busy||revision<0;
      addFile.disabled=addUrl.disabled=addFeature.disabled=more.disabled=blocked;
      list.querySelectorAll('button').forEach(function(control){
        control.disabled=blocked||control.dataset.shortcutBoundary==='true';
      });
      formRoot.querySelectorAll('button,input,select').forEach(function(control){
        control.disabled=busy||control.type==='submit'&&revision<0;
      });
      flushFocus();
    }
    function requestFocus(keys){
      pendingFocus=Array.isArray(keys)?keys:[keys];
      flushFocus();
    }
    function flushFocus(){
      if(busy||!pendingFocus)return;
      var keys=pendingFocus;
      pendingFocus=null;
      if(root.hidden||!root.contains(document.activeElement)&&document.activeElement!==document.body)return;
      var controls=Array.from(root.querySelectorAll('[data-shortcut-key]'));
      for(var key of keys){
        var target=controls.find(function(control){return control.dataset.shortcutKey===key&&!control.disabled&&control.getClientRects().length;});
        if(target){target.focus();return;}
      }
    }
    function setStatus(text){status.textContent=text||'';}
    function fail(error){var message=error&&error.message||tr('操作未完成，请重试','Could not complete this action. Try again.');setStatus(message);toast(message);}
    function unpinnedFeatures(){
      return features.filter(function(feature){return !items.some(function(item){return item.kind==='feature'&&item.target===feature.id;});});
    }
    function draw(){
      var focused=root.contains(document.activeElement)?document.activeElement.dataset.shortcutKey:null;
      list.replaceChildren();
      addFeature.hidden=!openFeature||!bridge||typeof bridge.addBotShortcutFeature!=='function'||!unpinnedFeatures().length;
      more.hidden=items.length<=3;
      more.setAttribute('aria-expanded',String(expanded));
      more.textContent=expanded?tr('收起快捷方式','Show fewer shortcuts'):tr('全部快捷方式','All shortcuts')+' ('+items.length+')';
      if(!items.length&&revision>=0){var empty=node('li',addFeature.hidden?tr('固定常用文件、HTML 控制台或网页。','Pin frequently used files, HTML consoles or web pages.'):tr('固定常用功能、文件或网页。','Pin frequently used features, files or web pages.'),'bot-shortcut-empty');empty.dataset.uiDetailNote='true';list.append(empty);}
      (expanded?items:items.slice(0,3)).forEach(function(item,index){
        var row=node('li',undefined,'bot-shortcut-row');
        var open=button('', 'open:'+item.id,function(){invoke('openBotShortcut',{id:item.id},'open:'+item.id);});open.className='bot-shortcut-open';open.title=item.kind==='feature'?item.label:item.target;
        var kind=node('span',item.kind==='feature'?tr('功能','APP'):item.kind==='url'?tr('网页','WEB'):/\.html?$/i.test(item.target)?'HTML':tr('文件','FILE'),'bot-shortcut-kind');kind.setAttribute('aria-hidden','true');
        if(item.kind==='feature'&&item.target==='feishu-customer-service'){
          kind=node('img',undefined,'ob-feishu-shortcut-mark');
          kind.src='assets/app-logos/feishu.png';kind.alt='';kind.width=16;kind.height=16;
        }
        var label=node('span',item.label,'bot-shortcut-label');open.append(kind,label);
        var edit=button(tr('改名','Rename'),'rename:'+item.id,function(){showForm('rename',item,'rename:'+item.id);});edit.className='bot-shortcut-action';edit.setAttribute('aria-label',tr('改名：','Rename: ')+item.label);
        var remove=button('×','remove:'+item.id,function(){invoke('removeBotShortcut',{id:item.id},'remove:'+item.id);});remove.className='bot-shortcut-action';remove.title=tr('移除快捷方式','Remove shortcut');remove.setAttribute('aria-label',tr('移除快捷方式：','Remove shortcut: ')+item.label);
        row.append(open);
        if((expanded||items.length<=3)&&items.length>1&&bridge&&typeof bridge.moveBotShortcut==='function'){
          var move=function(direction){
            var key='move:'+direction+':'+item.id;
            var control=button(direction<0?'↑':'↓',key,function(){invoke('moveBotShortcut',{id:item.id,direction:direction},key);});
            control.className='bot-shortcut-action';
            control.dataset.shortcutBoundary=String(index+direction<0||index+direction>=items.length);
            control.setAttribute('aria-label',(direction<0?tr('上移：','Move up: '):tr('下移：','Move down: '))+item.label);
            return control;
          };
          row.append(move(-1),move(1));
        }
        row.append(edit,remove);list.append(row);
      });
      if(focused)pendingFocus=[focused];
      syncControls();
    }
    function closeForm(key){
      var focus=key||restoreKey;
      formRoot.replaceChildren();
      addUrl.setAttribute('aria-expanded','false');
      addFeature.setAttribute('aria-expanded','false');
      restoreKey=null;
      if(focus)requestFocus(focus);
    }
    function showForm(next,item,key){
      if(busy||!bot||revision<0)return;
      if(restoreKey===key){
        formRoot.querySelector('input,select')?.focus();
        return;
      }
      var choices=next==='feature'?unpinnedFeatures():[];
      if(next==='feature'&&!choices.length)return;
      restoreKey=key;formRoot.replaceChildren();
      addUrl.setAttribute('aria-expanded',String(next==='url'));
      addFeature.setAttribute('aria-expanded',String(next==='feature'));
      var form=node('form',undefined,'bot-shortcut-form'),nameLabel=node('label',tr('名称','Name')),name=node('input');
      var title=next==='feature'?tr('固定功能','Pin a feature'):next==='url'?tr('固定网页','Pin a web link'):tr('改名快捷方式','Rename shortcut');
      form.setAttribute('aria-label',title);
      name.id=formId+'-label';name.name='label';nameLabel.htmlFor=name.id;
      name.dataset.shortcutKey='form-name';
      name.type='text';name.maxLength=80;name.value=item?item.label:'';name.placeholder=next==='url'?tr('可选，默认使用网址','Optional; defaults to the URL'):'';
      name.required=next==='rename';nameLabel.append(name);
      var url=null,featureInput=null;
      if(next==='url'){var urlLabel=node('label',tr('网页地址','Web address'));url=node('input');url.type='url';url.id=formId+'-url';url.name='url';url.dataset.shortcutKey='form-url';urlLabel.htmlFor=url.id;url.required=true;url.maxLength=4096;url.placeholder='https://…';url.autocomplete='url';url.spellcheck=false;urlLabel.append(url);form.append(urlLabel);}
      if(next==='feature'){
        featureInput=node('select');
        featureInput.id=formId+'-feature';featureInput.name='feature';featureInput.required=true;
        featureInput.dataset.shortcutKey='form-feature';
        var featureLabel=node('label',tr('要固定的功能','Feature to pin'));
        featureLabel.htmlFor=featureInput.id;
        choices.forEach(function(feature){var option=node('option',feature.label);option.value=feature.id;featureInput.append(option);});
        featureLabel.append(featureInput);
        form.append(featureLabel);
      }else form.append(nameLabel);
      var actions=node('div',undefined,'bot-shortcut-form-actions'),save=node('button',next==='feature'?tr('固定','Pin'):tr('保存','Save')),cancel=button(tr('取消','Cancel'),'form-cancel',function(){if(!busy)closeForm();});
      save.type='submit';
      save.dataset.shortcutKey='form-save';
      actions.append(cancel,save);form.append(actions);
      form.addEventListener('keydown',function(event){if(event.key==='Escape'&&!event.isComposing){event.preventDefault();if(!busy)closeForm();}});
      form.addEventListener('submit',function(event){
        event.preventDefault();if(busy||!form.reportValidity())return;
        if(featureInput){invoke('addBotShortcutFeature',{featureId:featureInput.value,
          ...(typeof scopeKey==='string'&&scopeKey?{featureScope:scopeKey}:{})},key,true);return;}
        var data=next==='url'?{url:url.value.trim(),...(name.value.trim()?{label:name.value.trim()}:{})}:{id:item.id,label:name.value.trim()};
        invoke(next==='url'?'addBotShortcutUrl':'renameBotShortcut',data,key,true);
      });
      formRoot.append(form);(featureInput||url||name).focus();
    }
    async function load(id,gen,preserveStatus){
      if(!bridge)return;
      var sequence=++loadSequence;
      function current(){return isCurrent(id,gen)&&sequence===loadSequence;}
      var focused=root.contains(document.activeElement)?document.activeElement.dataset.shortcutKey:null;
      if(focused&&!pendingFocus)pendingFocus=[focused,'add-file'];
      loading=true;
      syncControls();
      if(!preserveStatus&&!acting)setStatus(tr('正在读取…','Loading…'));
      try{
        var result=await bridge.listBotShortcuts({botId:id});
        if(!current())return;
        if(!result||!result.ok||result.botId!==id||!Number.isSafeInteger(result.revision)||result.revision<0){
          throw new Error(result&&result.message||tr('快捷方式读取失败','Could not load shortcuts'));
        }
        if(result.revision>=revision){
          revision=result.revision;
          requestedRevision=Math.max(requestedRevision,revision);
          items=Array.isArray(result.items)?result.items:[];
          features=Array.isArray(result.features)?result.features:[];
          draw();
        }
        if(!preserveStatus&&!acting)setStatus('');
      }catch(error){
        if(!current())return;
        revision=-1;
        draw();
        fail(error);
        var retry=button(tr('重试','Retry'),'retry',function(){load(id,gen);});
        status.append(' ',retry);
      }finally{
        if(current()){
          loading=false;
          syncControls();
        }
      }
    }
    async function invoke(method,data,key,closeOnSuccess){
      if(busy||!bot||revision<0)return;
      var id=bot.id,gen=generation,expected=revision;
      var focused=root.contains(document.activeElement)?document.activeElement.dataset.shortcutKey:null;
      var nextFocus=closeOnSuccess?[focused,'form-save']:[key];
      var removedIndex=method==='removeBotShortcut'?items.findIndex(function(item){return item.id===data.id;}):-1;
      acting=true;
      syncControls();
      if(method==='removeBotShortcut')setStatus(tr('正在移除…','Removing…'));
      else if(method==='openBotShortcut')setStatus(tr('正在打开…','Opening…'));
      else if(method==='addBotShortcutFiles')setStatus(tr('正在等待文件选择…','Waiting for file selection…'));
      else setStatus(tr('正在保存…','Saving…'));
      try{
        var result=await bridge[method]({botId:id,expectedRevision:expected,...data});
        if(!isCurrent(id,gen))return;
        if(!result||!result.ok)throw Object.assign(new Error(result&&result.message||tr('操作未完成','Action did not complete')),{code:result&&result.code});
        if(result.botId&&result.botId!==id)throw new Error(tr('快捷方式归属已变化','Shortcut owner changed'));
        if(Array.isArray(result.items)&&Number.isSafeInteger(result.revision)&&result.revision>=revision){
          items=result.items;
          revision=result.revision;
          requestedRevision=Math.max(requestedRevision,revision);
          draw();
        }
        if(method==='openBotShortcut'&&result.kind==='feature'){
          if(!openFeature||typeof result.featureId!=='string')throw new Error(tr('功能入口不可用','This feature is unavailable'));
          await openFeature(result.featureId,id);
        }
        if(!isCurrent(id,gen))return;
        setStatus('');
        if(closeOnSuccess){
          var pinned=method==='addBotShortcutFeature'&&items.find(function(item){return item.kind==='feature'&&item.target===data.featureId;});
          if(pinned&&items.indexOf(pinned)>=3&&!expanded){expanded=true;draw();}
          closeForm(pinned?'open:'+pinned.id:key);
          nextFocus=null;
        }else if(removedIndex>=0){
          var visible=expanded?items:items.slice(0,3);
          var neighbor=visible[Math.min(removedIndex,visible.length-1)];
          nextFocus=[neighbor&&'open:'+neighbor.id,'add-file'];
        }else if(method==='moveBotShortcut'){
          nextFocus=[key,'move:'+(-data.direction)+':'+data.id,'open:'+data.id];
        }
      }catch(error){
        if(isCurrent(id,gen)){
          fail(error);
          if(error?.code==='STALE_REVISION'||error?.code==='BOT_SHORTCUTS_SCOPE_CHANGED'){
            requestedRevision=-1;
            await load(id,gen,true);
          }
        }
      }finally{
        if(isCurrent(id,gen)){
          acting=false;
          if(nextFocus)pendingFocus=nextFocus;
          syncControls();
        }
      }
    }
    return {
      render:function(next,nextScope){
        if(disposed)return;
        var nextStamp=next?String(next.createdAt):undefined;
        var changed=!bot||!next||bot.id!==next.id||ownerStamp!==nextStamp||scopeKey!==nextScope;
        bot=next||null;
        ownerStamp=nextStamp;
        scopeKey=nextScope;
        root.hidden=!bot||!bridge;
        if(changed){
          generation++;
          expanded=loading=acting=false;
          revision=requestedRevision=-1;
          items=[];
          features=[];
          restoreKey=pendingFocus=null;
          closeForm();
          setStatus('');
          draw();
        }
        if(!bot||!bridge)return;
        var value=Number.isSafeInteger(bot.pinnedShortcutsRevision)?bot.pinnedShortcutsRevision:0;
        if(changed||value>requestedRevision){requestedRevision=value;load(bot.id,generation);}
      },
      refresh:function(){if(bot&&!disposed)return load(bot.id,generation);},
      destroy:function(){disposed=true;generation++;root.replaceChildren();}
    };
  }
  global.OpenBotShortcuts=Object.freeze({mount:mount});
})(window);
