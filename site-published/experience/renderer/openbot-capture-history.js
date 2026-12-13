/* Persistent media viewer for chat attachments. Capture permissions belong to the optional writer. */
(function(root,factory){
  var api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  if(root)root.OpenBotCaptureHistory=api;
})(typeof window==='object'?window:null,function(){
  'use strict';

  var sources=['app','application','screen'];
  var idPattern=/^[a-f0-9]{32}$/i;
  function safeText(value,maxLength){return typeof value==='string'?value.trim().slice(0,maxLength||180):'';}
  function validPoster(value){return typeof value==='string'&&/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);}
  function validMediaUrl(value){return typeof value==='string'&&/^openbot-recording:\/\/[A-Za-z0-9._~-]{1,256}\/[a-f0-9]{32}$/i.test(value);}
  function recordingMetadata(value){
    if(!value||!idPattern.test(String(value.recordingId||''))||!Number.isFinite(Number(value.at))||
      !Number.isInteger(Number(value.width))||Number(value.width)<=0||!Number.isInteger(Number(value.height))||Number(value.height)<=0||
      !Number.isFinite(Number(value.durationSeconds))||Number(value.durationSeconds)<0||!Number.isFinite(Number(value.bytes))||Number(value.bytes)<0||
      sources.indexOf(value.source)<0||!value.audio||value.audio.system!==true||typeof value.audio.microphone!=='boolean')return null;
    var result={recordingId:String(value.recordingId).toLowerCase(),at:Number(value.at),width:Number(value.width),height:Number(value.height),
      source:value.source,durationSeconds:Number(value.durationSeconds),bytes:Number(value.bytes),audio:{system:true,microphone:value.audio.microphone}};
    if(value.audioMode==='system'||value.audioMode==='system-and-microphone')result.audioMode=value.audioMode;
    if(typeof value.targetName==='string'&&value.targetName.trim())result.targetName=safeText(value.targetName,120);
    if(Number.isInteger(Number(value.frameCount))&&Number(value.frameCount)>=0)result.frameCount=Number(value.frameCount);
    if(typeof value.stopReason==='string'&&value.stopReason.trim())result.stopReason=safeText(value.stopReason,100);
    return result;
  }
  var imageCache=new Map();
  var imageLoads=new Map();
  var imageCacheLimit=8;

  function captureKey(botId,captureId){return String(botId)+'\u0000'+String(captureId);}
  function isImageDataUrl(value){return typeof value==='string'&&/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);}
  function normalizeSource(value){return value==='previous-app'?value:(sources.indexOf(value)>=0?value:'app');}
  function getCachedImage(key){
    if(!imageCache.has(key))return null;
    var value=imageCache.get(key);imageCache.delete(key);imageCache.set(key,value);return value;
  }
  function cacheImage(key,value){
    imageCache.delete(key);imageCache.set(key,value);
    while(imageCache.size>imageCacheLimit)imageCache.delete(imageCache.keys().next().value);
  }
  function validMetadata(value){
    return !!value&&/^[a-f0-9]{32}$/.test(String(value.captureId||''))&&Number.isFinite(Number(value.at))&&
      Number.isInteger(Number(value.width))&&Number(value.width)>0&&Number.isInteger(Number(value.height))&&Number(value.height)>0;
  }


  function rememberScreenshot(botId,captureId,dataUrl){
    if(isImageDataUrl(dataUrl))cacheImage(captureKey(botId,captureId),dataUrl);
  }

  function create(options){
    var bridge=options.bridge,dialog=options.dialog,dialogTitle=options.dialogTitle,dialogRetry=options.dialogRetry;
    var dialogStatus=options.dialogStatus,dialogSend=options.dialogSend,video=options.video;
    var imageDialog=null,imageDialogImage=null,imageDialogTitle=null,previewEpoch=0,previewRecord=null;
    function tr(zh,en){return options.translate?options.translate(zh,en):zh;}
    function botName(botId){return safeText(options.getBotName&&options.getBotName(botId),100)||tr('原 Bot','Original Bot');}
    function setDialogMessage(value,isError){
      if(!dialogStatus)return;
      dialogStatus.textContent=value||'';dialogStatus.hidden=!value;dialogStatus.dataset.error=isError?'true':'false';
    }
    function recordingSourceTitle(source){
      if(source==='application')return tr('应用窗口','Application window');
      if(source==='screen')return tr('当前屏幕','Current screen');
      if(source==='browser')return tr('当前网页','Current web page');
      return tr('当前 Bot Studio','Current Bot Studio');
    }
    function recordingSourceLabel(value,uiKind){
      var browserPlayback=uiKind==='browser-playback'||value&&(value.uiKind==='browser-playback'||value.kind==='browser-playback');
      var label=browserPlayback?tr('当前网页','Current web page'):recordingSourceTitle(value&&value.source),target=safeText(value&&value.targetName,120);
      return target&&label.toLocaleLowerCase().indexOf(target.toLocaleLowerCase())<0?label+' · '+target:label;
    }
    function formatDuration(value){
      var seconds=Math.max(0,Math.floor(Number(value)||0)),minutes=Math.floor(seconds/60),remain=seconds%60;
      return String(minutes).padStart(2,'0')+':'+String(remain).padStart(2,'0');
    }
    function captureSourceTitle(source){
      if(source==='previous-app')return tr('上一个应用','Previous app');
      if(source==='screen')return tr('当前屏幕','Current screen');
      if(source==='application')return tr('应用窗口','Application window');
      return tr('当前 Bot Studio','Current Bot Studio');
    }
    function captureSourceLabel(metadata){
      metadata=metadata||{};
      var source=normalizeSource(metadata.source),label=captureSourceTitle(source),target=safeText(metadata.targetName,120);
      if(target&&label.toLocaleLowerCase().indexOf(target.toLocaleLowerCase())<0)label+=' · '+target;
      return label;
    }
    async function loadPreview(botId,metadata,epoch){
      if(!bridge||typeof bridge.readAppRecording!=='function')throw new Error(tr('读取录制服务不可用。','The recording reader is unavailable.'));
      var result=await bridge.readAppRecording({botId:String(botId),recordingId:metadata.recordingId});
      if(epoch!==previewEpoch||!dialog||!dialog.open)return;
      if(!result||result.ok!==true)throw new Error((result&&result.message)||tr('无法读取录制。','Could not read the recording.'));
      var mediaUrl=result.mediaUrl;
      if(!validMediaUrl(mediaUrl))throw new Error(tr('录制地址无效。','The recording URL is invalid.'));
      if(result.dataUrl&&validPoster(result.dataUrl))video.poster=result.dataUrl;else video.removeAttribute('poster');
      video.src=mediaUrl;video.hidden=false;video.load();setDialogMessage('',false);
    }
    function openRecording(botId,metadata,send,uiKind){
      metadata=recordingMetadata(metadata);if(!metadata||!dialog||!video)return;
      previewRecord={botId:String(botId),metadata:metadata,send:typeof send==='function'&&metadata.source!=='browser'?send:null,uiKind:uiKind||''};
      var epoch=++previewEpoch;
      if(dialogTitle)dialogTitle.textContent=tr('录制预览','Recording preview')+' · '+botName(botId)+' · '+recordingSourceLabel(metadata,uiKind);
      if(video){video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.hidden=true;video.load();}
      if(dialogRetry)dialogRetry.hidden=true;
      if(dialogSend){dialogSend.hidden=!previewRecord.send;dialogSend.textContent=tr('发送给','Send to')+' '+botName(botId);}
      setDialogMessage(tr('正在读取录制…','Loading recording…'),false);
      if(!dialog.open)dialog.showModal();
      loadPreview(botId,metadata,epoch).catch(function(error){
        if(epoch!==previewEpoch)return;
        setDialogMessage(String(error&&error.message||error||tr('无法读取录制。','Could not read the recording.')),true);
        if(dialogRetry)dialogRetry.hidden=false;
      });
    }
    async function retryPreview(){
      if(!previewRecord)return;
      var epoch=++previewEpoch;video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.hidden=true;
      setDialogMessage(tr('正在重新读取录制…','Reloading recording…'),false);if(dialogRetry)dialogRetry.hidden=true;
      try{await loadPreview(previewRecord.botId,previewRecord.metadata,epoch);}
      catch(error){if(epoch===previewEpoch){setDialogMessage(String(error&&error.message||error),true);if(dialogRetry)dialogRetry.hidden=false;}}
    }
    function closePreview(){
      previewEpoch++;previewRecord=null;if(dialogSend)dialogSend.hidden=true;
      if(video){video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.hidden=true;video.load();}
      setDialogMessage('',false);if(dialogRetry)dialogRetry.hidden=true;
    }
    function durationLabel(metadata){return formatDuration(metadata&&metadata.durationSeconds);}
    function renderRecordingHistory(bot){
      if(!bot||!Array.isArray(bot.messages))return;
      var container=document.getElementById('messages');if(!container)return;
      bot.messages.forEach(function(message,index){
        var metadata=message&&message.role==='user'&&recordingMetadata(message.appRecording);
        if(!metadata)return;
        var bubble=container.querySelector('.msg.user[data-chat-index="'+index+'"]');
        if(!bubble||bubble.querySelector('.app-recording-attachment'))return;
        var button=document.createElement('button');button.type='button';button.className='app-recording-attachment';
        var ownerName=botName(String(bot.id)),display=recordingSourceLabel(metadata);
        button.setAttribute('aria-label',tr('播放录制','Play recording')+' · '+durationLabel(metadata)+' · '+display);
        button.title=button.getAttribute('aria-label');
        var icon=document.createElement('span');icon.className='app-recording-attachment-icon';icon.setAttribute('aria-hidden','true');
        icon.innerHTML='<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.5" y="3" width="15" height="14" rx="2"/><path d="m8 7 5 3-5 3z" fill="currentColor" stroke="none"/></svg>';
        var copy=document.createElement('span');copy.className='app-recording-attachment-copy';
        var heading=document.createElement('strong');heading.textContent=tr('屏幕录制','Screen recording')+' · '+durationLabel(metadata);
        var subtitle=document.createElement('small');subtitle.textContent=display+' · '+ownerName;
        copy.appendChild(heading);copy.appendChild(subtitle);button.appendChild(icon);button.appendChild(copy);
        button.addEventListener('click',function(){openRecording(String(bot.id),metadata);});
        bubble.appendChild(button);
      });
    }
    function loadCapture(botId,captureId){
      var key=captureKey(botId,captureId),cached=getCachedImage(key);
      if(cached)return Promise.resolve(cached);
      if(imageLoads.has(key))return imageLoads.get(key);
      if(!options.bridge||typeof options.bridge.readAppCapture!=='function')return Promise.reject(new Error(tr('桌面截图服务不可用','The desktop screenshot service is unavailable')));
      var promise=Promise.resolve().then(function(){return options.bridge.readAppCapture({botId:botId,captureId:captureId});}).then(function(result){
        if(!result||result.ok!==true||!isImageDataUrl(result.dataUrl))throw new Error((result&&result.message)||tr('无法读取这张界面截图','Could not read this screenshot'));
        cacheImage(key,result.dataUrl);
        return result.dataUrl;
      }).finally(function(){imageLoads.delete(key);});
      imageLoads.set(key,promise);
      return promise;
    }

    function updateThumbnail(buttonNode,dataUrl,error){
      if(!buttonNode||!buttonNode.isConnected)return;
      var image=buttonNode.querySelector('img'),copy=buttonNode.querySelector('.app-observation-thumb-copy');
      if(dataUrl&&image){image.src=dataUrl;image.hidden=false;if(copy)copy.hidden=true;buttonNode.removeAttribute('data-error');}
      else if(error&&copy){copy.textContent=tr('截图暂不可用','Screenshot unavailable');copy.hidden=false;buttonNode.dataset.error='true';}
    }

    function ensureDialog(){
      if(imageDialog)return;
      imageDialog=document.createElement('dialog');
      imageDialog.id='app-observation-viewer';
      imageDialog.className='app-observation-dialog';
      imageDialog.setAttribute('aria-labelledby','app-observation-dialog-title');
      var header=document.createElement('div');header.className='app-observation-dialog-header';
      imageDialogTitle=document.createElement('strong');imageDialogTitle.id='app-observation-dialog-title';
      var close=document.createElement('button');close.type='button';close.className='app-observation-dialog-close';
      close.setAttribute('aria-label',tr('关闭截图','Close screenshot'));close.title=close.getAttribute('aria-label');close.textContent='×';
      close.addEventListener('click',function(){if(imageDialog&&imageDialog.open)imageDialog.close();});
      header.appendChild(imageDialogTitle);header.appendChild(close);
      imageDialogImage=document.createElement('img');imageDialogImage.alt=tr('所附的界面截图','Attached screenshot');
      imageDialog.appendChild(header);imageDialog.appendChild(imageDialogImage);
      imageDialog.addEventListener('click',function(event){if(event.target===imageDialog)imageDialog.close();});
      document.body.appendChild(imageDialog);
    }

    function openImage(botId,metadata,buttonNode){
      var label=captureSourceLabel(metadata),image=getCachedImage(captureKey(botId,metadata.captureId));
      var promise=image?Promise.resolve(image):loadCapture(botId,metadata.captureId);
      promise.then(function(dataUrl){
        ensureDialog();
        imageDialogTitle.textContent=tr('界面截图','Screenshot')+' · '+label;
        imageDialogImage.alt=tr('所附的界面截图','Attached screenshot')+' · '+label;
        imageDialogImage.src=dataUrl;
        if(!imageDialog.open)imageDialog.showModal();
      }).catch(function(){updateThumbnail(buttonNode,null,true);});
    }

    function renderScreenshotHistory(bot){
      if(!bot||!Array.isArray(bot.messages))return;
      var container=document.getElementById('messages');
      if(!container)return;
      bot.messages.forEach(function(message,index){
        if(!message||message.role!=='user'||!validMetadata(message.appObservation))return;
        var bubble=container.querySelector('.msg.user[data-chat-index="'+index+'"]');
        if(!bubble||bubble.querySelector('.app-observation-attachment'))return;
        var metadata=message.appObservation,display=captureSourceLabel(metadata);
        var wrapper=document.createElement('div');wrapper.className='app-observation-attachment';
        var thumb=document.createElement('button');thumb.type='button';thumb.className='app-observation-thumb';
        thumb.setAttribute('aria-label',tr('查看所附的界面截图','View attached screenshot')+' · '+display);
        thumb.title=thumb.getAttribute('aria-label');
        var image=document.createElement('img');image.alt='';image.hidden=true;
        var copy=document.createElement('span');copy.className='app-observation-thumb-copy';
        copy.textContent=tr('正在读取界面截图…','Loading screenshot…');
        thumb.appendChild(image);thumb.appendChild(copy);
        thumb.addEventListener('click',function(){openImage(String(bot.id),metadata,thumb);});
        var caption=document.createElement('span');caption.className='app-observation-source-label';caption.textContent=display;
        wrapper.appendChild(thumb);wrapper.appendChild(caption);bubble.appendChild(wrapper);
        var cached=getCachedImage(captureKey(bot.id,metadata.captureId));
        if(cached)updateThumbnail(thumb,cached,false);
        else loadCapture(String(bot.id),metadata.captureId).then(function(dataUrl){updateThumbnail(thumb,dataUrl,false);})
          .catch(function(){updateThumbnail(thumb,null,true);});
      });
    }


    function closeRecording(){if(dialog&&dialog.open)dialog.close();}
    function stopSending(){
      if(previewRecord)previewRecord.send=null;
      if(dialogSend)dialogSend.hidden=true;
    }
    function keepRecordingSender(botId,recordingId){
      if(previewRecord&&previewRecord.send&&
        (previewRecord.botId!==String(botId)||previewRecord.metadata.recordingId!==recordingId))stopSending();
    }
    if(dialogSend)dialogSend.addEventListener('click',function(){
      if(previewRecord&&previewRecord.send)previewRecord.send();
    });
    if(options.dialogClose)options.dialogClose.addEventListener('click',closeRecording);
    if(dialogRetry)dialogRetry.addEventListener('click',retryPreview);
    if(dialog){
      dialog.addEventListener('close',closePreview);
      dialog.addEventListener('click',function(event){if(event.target===dialog)dialog.close();});
    }
    if(video)video.addEventListener('error',function(){
      if(!dialog||!dialog.open)return;
      setDialogMessage(tr('录制读取失败，可重新读取后再播放。','The recording could not be loaded. Reload it to play.'),true);
      if(dialogRetry)dialogRetry.hidden=false;
    });
    return Object.freeze({
      render: function(bot){renderRecordingHistory(bot);renderScreenshotHistory(bot);},
      openRecording:openRecording,closeRecording:closeRecording,stopSending:stopSending,
      keepRecordingSender:keepRecordingSender,
      sourceLabel:recordingSourceLabel,formatDuration:formatDuration
    });
  }
  return Object.freeze({
    create:create,normalizeRecording:recordingMetadata,validScreenshot:validMetadata,rememberScreenshot:rememberScreenshot
  });
});
