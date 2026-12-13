import {createTransport} from './transport.js';
const transport=createTransport(), el=id=>document.getElementById(id);
const readReceipt=async payload=>{
  const budgetMs=2000, began=performance.now(), signal=AbortSignal.timeout(budgetMs);
  const result=await transport.nativeHandoff(payload,{signal});
  if(signal.aborted || performance.now()-began>=budgetMs){
    throw new DOMException('Receipt read exceeded its deadline.','TimeoutError');
  }
  return result;
};
const params=new URLSearchParams(location.search);
const spaceId=params.get('spaceId')||'personal';
const rid=params.get('threadId')||'';
const ownerSecret=new URLSearchParams(location.hash.slice(1)).get('secret');
if(location.hash)history.replaceState(null,'',location.pathname+location.search);
const authenticate=ownerSecret?transport.bootstrapWithSecret(ownerSecret):transport.getSession();
let available=false,receiptLookup=false;
const ready=authenticate.then(()=>transport.nativeHandoffStatus()).then(status=>{
  available=status?.ok===true&&status.enabled===true;
  receiptLookup=available&&status.receiptLookup===true;
  const availability=el('availability');
  availability.textContent=available?'原生接续宿主已连接。':status?.reason==='HOST_REQUIRED'
    ?'这个 Web 目前没有原生接续宿主，不能在这里切换。现有会话不受影响。'
    :status?.reason==='APPROVAL_REQUIRED'
      ?'独立宿主已启动，尚未开通当前 Web 的接续授权。'
      :'原生接续宿主当前不可用。不会自动切换或发送。';
  el('workspaceExit').hidden=available;
  el('source').hidden=!available;
  el('controls').hidden=!available;
  el('continuePanel').hidden=!available||!logical;
  if(receiptLookup&&rid&&!pending&&!sendPending)return restoreContext();
  update();
}).catch(error=>{
  el('availability').textContent=error?.status===401
    ?'请先在 BotStudio Web 登录，再打开此页。'
    :'暂时无法核对原生接续状态。没有发送或切换，请返回工作台后再试。';
  el('workspaceExit').hidden=false;
  update();
});
const source=el('sourceId'), confirm=el('confirm'), cancel=el('cancel');
source.value=rid;
const notice=text=>{el('notice').textContent=text;};
const storeKey='bs-native-handoff-pending-v2:'+JSON.stringify([spaceId,rid]);
const logicalKey='bs-native-handoff-logical-v3:'+JSON.stringify([spaceId,rid]);
const sendStorageKey='bs-native-handoff-send-v3:'+JSON.stringify([spaceId,rid]);
const receiptKey='bs-native-handoff-receipt-v1:'+JSON.stringify([spaceId,rid]);
let preview=null,pending=null,busy=false,logical=null,sending=false,sendPending=null,lastReceipt=null,checkingReceipt=false,needsReview=false,contextHold=false,contextBlocked=false;
try{
  const r=JSON.parse(sessionStorage.getItem(receiptKey)||'null');
  if(r?.id===rid && typeof r?.segment==='string' && typeof r?.operationId==='string'){lastReceipt=r;needsReview=r.needsReview===true;}
}catch{}
try{pending=JSON.parse(sessionStorage.getItem(storeKey)||'null');sendPending=JSON.parse(sessionStorage.getItem(sendStorageKey)||'null');}catch{}
if(pending&&rid&&pending.id!==rid)pending=null;
if(pending&&!rid&&typeof pending.id==='string')source.value=pending.id;
function update(){
  source.readOnly=!!rid||!!pending;
  const switchBlocked=sending||!!sendPending||needsReview||checkingReceipt||contextHold||contextBlocked;
  confirm.disabled=!available||busy||switchBlocked||(!preview&&!pending);
  confirm.textContent=pending?'继续已确认的交接':'确认并接续';
  el('previewButton').disabled=!available||busy||switchBlocked||!!pending;
  el('followUp').readOnly=sending||checkingReceipt;
  el('sendFollowUp').disabled=!available||busy||sending||!!pending||needsReview||checkingReceipt||contextHold||contextBlocked;
  const receipt=el('checkReceipt');
  receipt.hidden=!receiptLookup||!logical||!(lastReceipt||sendPending);
  receipt.disabled=busy||sending||checkingReceipt;
  const restore=el('restoreReceipt');
  restore.hidden=!receiptLookup||!rid||!!pending||!!sendPending;
  restore.disabled=busy||sending||checkingReceipt;
  el('timelineRefresh').disabled=!available||busy;
  cancel.hidden=!pending;
  cancel.disabled=!available||busy;
}
function save(p){pending=p;try{if(p)sessionStorage.setItem(storeKey,JSON.stringify(p));else sessionStorage.removeItem(storeKey);}catch{}update();}
function clearPreview(){preview=null;el('report').hidden=true;update();}
function saveReceipt(r){
  lastReceipt=r;needsReview=r?.needsReview===true;
  try{if(r)sessionStorage.setItem(receiptKey,JSON.stringify(r));else sessionStorage.removeItem(receiptKey);}catch{}
  update();
}
if(needsReview)el('receiptNotice').textContent='上次执行结果待核实。请先核对，不要重新派发。';
if(sendPending) el('sendNotice').textContent='有一条消息未收到确认。请用原文重试，确认后才能切换。';
if(pending) notice('有一次已确认的交接。刷新不会自动继续；请手动选择继续或取消。');
update();
function showLogical(id,segment){
  if(typeof id!=='string'||!id||typeof segment!=='string'||!segment)throw new Error('segment unconfirmed');
  logical={id,segment};el('continuePanel').hidden=!available;
  el('timeline').replaceChildren();el('timelineNote').textContent='';
  if(lastReceipt && (lastReceipt.id!==id||lastReceipt.segment!==segment)){
    saveReceipt(null);el('receiptNotice').textContent='';
  }
  update();
  try{sessionStorage.setItem(logicalKey,JSON.stringify(logical));}catch{}
}
try{const last=JSON.parse(sessionStorage.getItem(logicalKey)||'null');if(rid&&last?.id===rid)showLogical(rid,last.segment);}catch{}
source.addEventListener('input',()=>{if(!pending)clearPreview();});
el('source').addEventListener('submit',async e=>{
  e.preventDefault();
  if(!available||busy||sending||sendPending||pending||needsReview||checkingReceipt||contextHold||contextBlocked)return;
  clearPreview();busy=true;update();
  const id=source.value.trim();
  try {
    await ready;
    const {preview:p}=await transport.nativeHandoff({action:'preview',spaceId,sourceThreadId:id,operationId:crypto.randomUUID()});
    if(id!==source.value.trim())return;
    if(!['codex','claude'].includes(p.target))throw new Error('unknown target');
    el('detailsTitle').textContent='接续到 '+(p.target==='claude'?'Claude Code':'Codex');
    preview={id,digest:p.digest};
    for(const [node,key] of [['retained','retainedMessages'],['omitted','omittedRecords'],['redacted','redactedMessages']])el(node).textContent=String(p.report[key]);
    el('report').hidden=false;notice('仅预览，尚未生成目标会话。');
  }catch{notice('没有读取到预览，请确认宿主可用和会话 ID 正确。');}
  finally{busy=false;update();}
});
confirm.addEventListener('click',async()=>{
  if(!available||busy||sending||sendPending||needsReview||checkingReceipt||contextHold||contextBlocked||(!pending&&!preview))return;
  busy=true;update();
  try{
    await ready;
    if(!pending)save({id:preview.id,digest:preview.digest,request:crypto.randomUUID()});
    if(!pending.transactionId){
      const {transaction}=await transport.nativeHandoff({action:'prepare',spaceId,sourceThreadId:pending.id,previewDigest:pending.digest,operationId:pending.request});
      save({...pending,transactionId:transaction.id});
    }
    const {transaction}=await transport.nativeHandoff({action:'commit',spaceId,transactionId:pending.transactionId,operationId:pending.request+':commit'});
    if(transaction.status!=='committed')throw new Error('not committed');
    const stayedOn=pending.id;
    showLogical(stayedOn,transaction.targetThreadId);
    save(null);clearPreview();notice('原生接续已确认。');
  }catch(e){
    if(e.code==='UW_NATIVE_HANDOFF_SOURCE_CHANGED'&&!pending?.transactionId){
      save(null);clearPreview();notice('来源内容已变化。请重新查看预览，再决定是否继续。');
    }else notice('宿主未确认接续。可以手动重试；页面不会自动重放。');
  }finally{busy=false;update();}
});
cancel.addEventListener('click',async()=>{
  if(!available||busy||!pending)return;
  busy=true;update();
  try{
    await ready;
    if(!pending.transactionId){
      const {transaction:found}=await transport.nativeHandoff({action:'resolve',spaceId,sourceThreadId:pending.id,operationId:pending.request});
      if(!found?.id){notice('尚未确认准备请求的状态；刷新不会自动继续。');return;}
      save({...pending,transactionId:found.id});
    }
    const {transaction}=await transport.nativeHandoff({action:'cancel',spaceId,transactionId:pending.transactionId,operationId:pending.request+':cancel'});
    if(transaction.status!=='canceled')throw Error('cancellation unconfirmed');
    save(null);clearPreview();notice(transaction.nativeArtifacts==='may-remain'?'已取消。目标端可能仍留有准备文件，未自动删除。':
      transaction.nativeArtifacts==='quarantined'?'已取消。已把本应用创建的准备文件移到保留区，未删除内容。':'已取消。');
  }
  catch{notice('未能确认取消，请查看宿主状态。');}
  finally{busy=false;update();}
});

async function sendDigest(id,segment,instruction){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([spaceId,id,segment,instruction])));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
}
el('continueForm').addEventListener('submit',async e=>{
  e.preventDefault();
  if(!available||sending||busy||pending||!logical||needsReview||checkingReceipt||contextHold||contextBlocked)return;
  const instruction=el('followUp').value.trim();
  if(!instruction)return;
  const {id:sourceThreadId,segment:expectedSegmentId}=logical;
  sending=true;update();
  try {
    await ready;
    const digest=await sendDigest(sourceThreadId,expectedSegmentId,instruction);
    if(sendPending&&sendPending.digest!==digest){
      el('sendNotice').textContent='上一条消息尚未确认。请用原文重试，页面不会发送这条新文本。';
      return;
    }
    if(!sendPending){
      sendPending={digest,key:crypto.randomUUID()};
      try{sessionStorage.setItem(sendStorageKey,JSON.stringify(sendPending));}catch{}
    }
    const ack=await transport.nativeHandoff({action:'send',spaceId,sourceThreadId,operationId:sendPending.key,expectedSegmentId,instruction});
    if(ack.accepted!==true||ack.logicalThreadId!==sourceThreadId)throw new Error('unconfirmed');
    saveReceipt({id:sourceThreadId,segment:expectedSegmentId,operationId:sendPending.key});
    el('receiptNotice').textContent='';
    el('sendNotice').textContent='宿主已接收消息，执行结果尚未确认。';
    if(el('followUp').value.trim()===instruction)el('followUp').value='';
    sendPending=null;try{sessionStorage.removeItem(sendStorageKey);}catch{}
  } catch(error) {
    el('sendNotice').textContent=error?.code==='UW_NATIVE_HANDOFF_SEGMENT_CHANGED'
      ? '这条会话已在其他窗口切换执行者。本窗口不会把这条消息转投过去；请到当前会话核对发送状态。'
      : '尚未收到提交确认。消息保留，可以用原请求重试。';
  }
  finally{sending=false;update();}
});

async function restoreContext(){
  if(!receiptLookup||!rid||busy||sending||checkingReceipt||pending||sendPending)return;
  const note=el('restoreNotice');
  checkingReceipt=true;contextBlocked=true;update();
  note.textContent='正在核对当前会话。';
  try{
    const r=await readReceipt({action:'receipt-context',spaceId,sourceThreadId:rid,operationId:crypto.randomUUID()});
    if(r?.ok!==true||r.logicalThreadId!==rid||!['not-continued','ready','accepted','needs-review'].includes(r.state))throw Error('context unconfirmed');
    if(r.state!=='not-continued'){
      if(logical?.segment!==r.segmentId)showLogical(rid,r.segmentId);
    }else if(logical)throw Error('context changed');
    contextHold=r.state==='accepted'||r.state==='needs-review';
    contextBlocked=false;
    note.textContent=r.state==='needs-review'?'当前会话的执行结果待核实。请勿重发。':
      r.state==='accepted'?'当前会话已有任务正在执行。稍后可再次核对。':
      r.state==='ready'?'已找回当前会话，可继续发送。':'尚未建立原生接续，可以先查看预览。';
  }catch{note.textContent='暂时无法核对当前会话。没有发送或切换，请再核对一次。';}
  finally{checkingReceipt=false;update();}
}
el('restoreReceipt').addEventListener('click',restoreContext);

el('checkReceipt').addEventListener('click',async()=>{
  if(!receiptLookup||busy||sending||checkingReceipt||!logical)return;
  const snapshot=logical;
  const operationId=sendPending?.key||lastReceipt?.operationId;
  if(!operationId)return;
  checkingReceipt=true;update();
  const note=el('receiptNotice');
  note.textContent='正在核对原发送记录。';
  try{
    const r=await readReceipt({action:'receipt',spaceId,sourceThreadId:snapshot.id,
      expectedSegmentId:snapshot.segment,operationId});
    if(snapshot!==logical)return;
    const messages={'needs-review':'执行结果待核实。没有重发，请先确认执行记录。',
      completed:'执行已完成，回复已保存。',failed:'执行已确认失败。',canceled:'执行已确认取消。',
      accepted:'宿主已接收，执行尚未结束。',unconfirmed:'未能核实执行结果。页面不会重发。'};
    if(r?.ok!==true||r.logicalThreadId!==snapshot.id||!Object.hasOwn(messages,r.status))throw Error('unconfirmed receipt');
    const confirmed=r.status!=='unconfirmed';
    const hold=r.status==='needs-review'||(!confirmed&&needsReview);
    saveReceipt({id:snapshot.id,segment:snapshot.segment,operationId,needsReview:hold});
    if(confirmed&&sendPending?.key===operationId){
      const draft=el('followUp');
      const text=draft.value.trim();
      if(text&&await sendDigest(snapshot.id,snapshot.segment,text)===sendPending.digest&&draft.value.trim()===text)draft.value='';
      // A different draft stays intact; the lookup never submits it.
      sendPending=null;try{sessionStorage.removeItem(sendStorageKey);}catch{}
      el('sendNotice').textContent='';
    }
    note.textContent=messages[r.status];
  }catch{if(snapshot===logical)note.textContent='暂时无法核对上次执行。页面不会重发。';}
  finally{checkingReceipt=false;update();}
});

const adapterLabels={original:'原始会话',claude:'Claude Code',codex:'Codex'};
el('timelineRefresh').addEventListener('click',async()=>{
  if(!available||busy||!logical)return;
  const selected=logical;
  const output=el('timeline'), status=el('timelineNote');
  output.replaceChildren();
  status.textContent='正在读取已授权的最近消息。';
  try{
    const result=await transport.nativeHandoff({action:'timeline',spaceId,sourceThreadId:selected.id,operationId:crypto.randomUUID()});
    if(logical!==selected)return;
    if(result.logicalThreadId!==selected.id||!Array.isArray(result.timeline)||result.timeline.length>24)throw Error('timeline unconfirmed');
    const fragment=document.createDocumentFragment();
    for(const row of result.timeline){
      const item=document.createElement('li'), source=document.createElement('strong'), message=document.createElement('p');
      source.textContent=(Object.hasOwn(adapterLabels,row.adapter)?adapterLabels[row.adapter]:'会话来源')+
        ' · '+(row.role==='user'?'你':'助手');
      message.textContent=row.text+(row.truncated?'…':'');
      item.append(source,message);fragment.append(item);
    }
    output.replaceChildren(fragment);
    status.textContent=result.omittedEarlier>0?'仅显示最近 24 条，较早消息未展开。':'已显示当前授权的可见文本。';
  }catch{if(logical===selected)status.textContent='无法读取最近消息。没有发送或切换会话。';}
});
