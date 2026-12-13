(function (root) {
  'use strict';
  const tr=(zh,en)=>String(root.document.documentElement.lang).toLowerCase().startsWith('en')?en:zh;
  function mount(container,bridge){
    if(!container||typeof bridge?.sessionHandoffNative!=='function'||typeof bridge.sessionHandoffNativeEnabled!=='function')return null;
    const doc=container.ownerDocument;
    const make=(tag,text,cls)=>{const n=doc.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n;};
    const button=(zh,en)=>{const b=make('button',tr(zh,en),'ob-sh-btn');b.type='button';return b;};
    const box=make('section','','ob-sh-root ob-nh-root');
    box.setAttribute('aria-label',tr('原生接续','Native handoff'));
    const title=make('strong',tr('原生接续','Native handoff'),'ob-nh-title');
    const previewBtn=button('查看原生预览','Preview native handoff'), confirm=button('确认接续','Confirm native handoff');
    const cancel=button('取消原生交接','Cancel native handoff');
    const summary=make('div','','ob-nh-summary');
    const targetMark=make('span','','ob-nh-brand');targetMark.hidden=true;
    const targetName=make('span','','ob-nh-target-name');targetName.hidden=true;
    const report=make('div','','ob-nh-report');report.hidden=true;
    summary.append(targetMark,targetName,report);
    const status=make('div','','ob-nh-status');status.setAttribute('role','status');
    const guide=make('div','','ob-sh-actions ob-nh-actions');guide.append(previewBtn,confirm,cancel);
    const follow=make('form','','ob-nh-follow');
    const message=make('textarea','','ob-nh-input');message.rows=2;message.maxLength=6000;
    message.setAttribute('aria-label',tr('原会话的新消息','New message in the same conversation'));
    const sendBtn=button('发送到原会话','Send to same conversation');sendBtn.type='submit';sendBtn.classList.add('ob-nh-send','primary');
    const sendStatus=make('div','','ob-nh-status');sendStatus.setAttribute('role','status');
    follow.append(message,sendBtn,sendStatus);
    box.append(title,summary,guide,status,follow);container.replaceChildren(box);
    previewBtn.classList.add('link');
    cancel.classList.add('link');
    let ctx, key, approved, checked, pending, active=false, busy=false, sending=false, enabled=false, revision=0;
    const setTarget=target=>{
      targetMark.replaceChildren();
      if(!['codex','claude'].includes(target)){
        targetMark.hidden=true;targetName.hidden=true;targetName.textContent='';summary.hidden=report.hidden;return;
      }
      const label=target==='claude'?'Claude Code':'Codex';
      const brand=root.OpenBotAgentBrand?.createLogo?.(doc,target,{size:18,className:'ob-nh-target-logo'});
      if(brand)targetMark.append(brand);
      targetMark.hidden=!brand;
      targetName.textContent=label;
      targetName.hidden=false;
      summary.hidden=false;
    };
    const optionalRead=(suffix)=>{try{return root.localStorage.getItem(key+suffix);}catch{return null;}};
    const optionalSet=(suffix,value)=>{try{if(value===null)root.localStorage.removeItem(key+suffix);else root.localStorage.setItem(key+suffix,value);}catch{}};
    const save=()=>{
      try{if(pending)root.localStorage.setItem(key,JSON.stringify(pending));else root.localStorage.removeItem(key);}catch{}
    };
    const render=()=>{
      container.hidden=!enabled||!ctx;
      previewBtn.disabled=busy||!!pending;
      previewBtn.hidden=!!pending;
      confirm.disabled=busy||(!checked&&!pending);
      confirm.hidden=!checked&&!pending;
      confirm.classList.toggle('primary',!!checked||!!pending);
      if(pending){
        confirm.textContent=tr('继续','Continue');
        confirm.setAttribute('aria-label',tr('继续已确认的接续','Continue confirmed handoff'));
      }else{
        confirm.textContent=tr('确认接续','Confirm native handoff');
        confirm.removeAttribute('aria-label');
      }
      cancel.hidden=!pending;
      cancel.disabled=busy;
      if(pending){
        cancel.textContent=tr('取消','Cancel');
        cancel.setAttribute('aria-label',tr('取消原生交接','Cancel native handoff'));
      }else{
        cancel.textContent=tr('取消原生交接','Cancel native handoff');
        cancel.removeAttribute('aria-label');
      }
      report.hidden=!checked;
      follow.hidden=!active;
      sendBtn.disabled=sending||busy||!!pending;
    };
    const clear=()=>{checked=null;report.textContent='';report.hidden=true;setTarget(null);};
    function load(){
      try{
        const p=JSON.parse(root.localStorage.getItem(key)||'null');
        return p&&/^[a-f0-9]{64}$/.test(p.digest)&&/^[a-f0-9-]{36}$/.test(p.operationId)&&
          (!p.transactionId||/^[a-zA-Z0-9_.:-]{1,160}$/.test(p.transactionId))
          ?{...p,target:['codex','claude'].includes(p.target)?p.target:null}:null;
      }catch{return null;}
    }
    const update=async value=>{
      if(!value?.threadId||!value?.spaceId){
        ctx=null;key=null;pending=null;active=false;busy=false;sending=false;message.value='';sendStatus.textContent='';clear();revision++;render();return;
      }
      if(ctx?.threadId===value.threadId&&ctx?.spaceId===value.spaceId)return;
      const current=++revision;
      ctx={spaceId:value.spaceId,threadId:value.threadId};key='ob-native-transaction-v1:'+JSON.stringify([ctx.spaceId,ctx.threadId]);
      pending=load();active=optionalRead(':active')==='yes';busy=false;sending=false;message.value='';sendStatus.textContent='';clear();
      if(pending?.target)setTarget(pending.target);
      enabled=false;render();
      approved=await bridge.sessionHandoffNativeEnabled().catch(()=>({ok:false}));
      if(current!==revision)return;
      enabled=approved?.ok===true&&approved.enabled===true;
      status.textContent=pending?tr('已确认交接。刷新页面后需要手动继续。','Handoff confirmed. Reloading will not continue it automatically.'):'';
      render();
    };
    function run(fn){
      return async()=>{
        if(!enabled||!ctx||busy)return;
        const tag=revision, requestCtx={...ctx};
        const same=()=>revision===tag;
        const call=payload=>bridge.sessionHandoffNative({spaceId:requestCtx.spaceId,...payload}).then(result=>{
          if(!result?.ok)throw Object.assign(Error('Native request unconfirmed'),{code:result?.code});
          return result;
        });
        busy=true;status.textContent='';render();
        try{await fn(call,requestCtx,same);}
        catch(e){
          if(!same())return;
          if(e.code==='UW_NATIVE_HANDOFF_SOURCE_CHANGED'&&!pending?.transactionId){
            pending=null;save();clear();status.textContent=tr('来源或目标有变化，请重新预览。','Source or target changed. Preview again.');
          } else status.textContent=tr('宿主尚未确认，可手动重试；不会自动重放。','Not confirmed by the host. Retry manually; nothing is replayed automatically.');
        }
        finally{if(same()){busy=false;render();}}
      };
    }
    previewBtn.addEventListener('click',run(async(call,context,same)=>{
      if(pending)return;
      clear();
      const {preview:p}=await call({action:'preview',sourceThreadId:context.threadId,operationId:root.crypto.randomUUID()});
      if(!same())return;
      if(!['codex','claude'].includes(p.target)||!/^[a-f0-9]{64}$/.test(p.digest))throw Error('Invalid preview');
      checked=p;
      report.hidden=false;
      setTarget(p.target);
      const count=key=>Number.isSafeInteger(p.report?.[key])?p.report[key]:'?';
      report.textContent=tr(
        '保留 '+count('retainedMessages')+' 条 · 跳过 '+count('omittedRecords')+' 条 · 脱敏 '+count('redactedMessages')+' 条',
        'Retained '+count('retainedMessages')+' · Omitted '+count('omittedRecords')+' · Redacted '+count('redactedMessages'));
      status.textContent=tr('只读预览，尚未创建目标会话。','Read-only preview. No target session has been created.');
    }));
    confirm.addEventListener('click',run(async(call,context,same)=>{
      if(!pending&&!checked)return;
      if(!pending){pending={digest:checked.digest,operationId:root.crypto.randomUUID(),target:checked.target};save();}
      const ownedPending=pending;
      if(!ownedPending.transactionId){
        const {transaction}=await call({action:'prepare',sourceThreadId:context.threadId,previewDigest:ownedPending.digest,operationId:ownedPending.operationId});
        if(!same())return;
        pending={...ownedPending,transactionId:transaction.id};save();
      }
      const {transaction}=await call({action:'commit',transactionId:pending.transactionId,operationId:pending.operationId+':commit'});
      if(!same())return;
      if(transaction.status!=='committed')throw Error('Not committed');
      const target=ownedPending.target||checked?.target;
      pending=null;save();clear();setTarget(target);active=true;optionalSet(':active','yes');
      status.textContent=tr('已原生接续，仍在同一逻辑会话。','Native handoff confirmed. The logical conversation is unchanged.');
    }));
    cancel.addEventListener('click',run(async(call,_ctx,same)=>{
      if(!pending)return;
      if(!pending.transactionId){
        const {transaction:found}=await call({action:'resolve',sourceThreadId:_ctx.threadId,operationId:pending.operationId});
        if(!same())return;
        if(!found?.id){
          status.textContent=tr('未确认准备请求的状态，刷新不会自动继续。','The prepare request could not be confirmed. Reloading will not continue it.');
          return;
        }
        pending={...pending,transactionId:found.id};save();
      }
      const {transaction}=await call({action:'cancel',transactionId:pending.transactionId,operationId:pending.operationId+':cancel'});
      if(!same())return;
      if(transaction.status!=='canceled')throw Error('Not canceled');
      pending=null;save();clear();status.textContent=transaction.nativeArtifacts==='may-remain'
        ?tr('已取消交接。目标端可能仍留有准备文件，未自动删除。','Handoff canceled. A prepared native file may remain; nothing was automatically deleted.')
        :transaction.nativeArtifacts==='quarantined'
          ?tr('已取消交接。已把本应用创建的准备文件移到保留区，未删除内容。','Handoff canceled. The app-created preparation was preserved separately, not deleted.')
          :tr('原生交接已取消。','Native handoff canceled.');
    }));
    follow.addEventListener('submit',async event=>{
      event.preventDefault();
      if(!enabled||!active||busy||sending||pending||!ctx)return;
      const instruction=message.value.trim();if(!instruction)return;
      const requestCtx={...ctx},tag=revision;
      sending=true;sendStatus.textContent='';render();
      try{
        const hash=await root.crypto.subtle.digest('SHA-256',new TextEncoder().encode(instruction));
        if(revision!==tag)return;
        const digest=Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
        let sendRequest;
        try{sendRequest=JSON.parse(optionalRead(':send'));}catch{}
        if(sendRequest?.digest!==digest||!/^[a-f0-9-]{36}$/.test(sendRequest.operationId||'')){
          sendRequest={digest,operationId:root.crypto.randomUUID()};optionalSet(':send',JSON.stringify(sendRequest));
        }
        const receipt=await bridge.sessionHandoffNative({action:'send',spaceId:requestCtx.spaceId,sourceThreadId:requestCtx.threadId,
          operationId:sendRequest.operationId,instruction});
        if(revision!==tag)return;
        if(receipt?.accepted!==true||receipt.logicalThreadId!==requestCtx.threadId)throw Error('Send was not confirmed');
        optionalSet(':send',null);
        if(message.value.trim()===instruction)message.value='';
        sendStatus.textContent=tr('消息已送到原会话。','Message sent to the same conversation.');
      } catch {
        if(revision===tag)sendStatus.textContent=tr('没有收到回执。消息保留，可手动重试。','No receipt. Draft kept; retry manually.');
      } finally {if(revision===tag){sending=false;render();}}
    });
    render();
    return {update};
  }
  root.OpenBotNativeHandoff={mount};
})(window);
