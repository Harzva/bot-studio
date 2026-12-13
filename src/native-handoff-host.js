'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { sha } = require('./unified-provenance');
const { CodexAppServerClient } = require('./codex-app-server');
const { resolveCodexWorkspaceContext } = require('./codex-workspace-executor');
const { prepareNativeFork, parseNativeText, CODEX_FORK_VERSIONS } = require('./native-codex-fork-adapter');

function guardError(code) { return Object.assign(new Error(code), {code}); }

// Only an authenticated host bootstrap may supply the pinned runtime. Never
// resolve an executable, directory or credential from a message or JS IPC body.
function createCodexNativeHandoffPreparer({resolvePinnedOptions}) {
  if (typeof resolvePinnedOptions !== 'function') throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
  return async ({spaceId,transaction,sourceThread,targetThread,execution,messages,assertStillCurrent}) => {
    const pin = await resolvePinnedOptions({spaceId, transaction, targetThread, execution});
    if (!pin || typeof pin.beforeExecute !== 'function') throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
    assertStillCurrent();
    const env = { ...pin.env };
    const input = { bin:pin.bin, cwd:execution.cwd, env, beforeExecute:() => { assertStillCurrent(); pin.beforeExecute(); },
      ...(pin.codexHome ? {codexHome:pin.codexHome} : {}) };
    const ctx = resolveCodexWorkspaceContext(input);
    ctx.guard();
    const version = execFileSync(ctx.binary,['--version'],{ cwd:ctx.cwd,env:ctx.runtime.env,
      encoding:'utf8',timeout:2500,maxBuffer:4096, stdio:['ignore','pipe','ignore'] }).trim();
    const codexVersion = CODEX_FORK_VERSIONS.find(value => version === 'codex-cli ' + value);
    if (!codexVersion) throw guardError('BRIDGE_TARGET_VERSION_UNVERIFIED');
    const raw = Buffer.from(messages.map(row => JSON.stringify(row)).join('\n')+'\n');
    const plan = prepareNativeFork('codex',{kind:'botstudio',raw,operationId:transaction.id,
      timestamp:transaction.preparedAt,spaceId,ownerBotId:sourceThread.participatingBotRef?.id || sourceThread.botRef.id,
      threadId:targetThread.id,projectRoot:ctx.canonicalCwd,codexHome:ctx.home,codexVersion,
      ...(pin.modelProvider?{modelProvider:pin.modelProvider}:{})});
    ctx.guard();
    plan.publish({managedPublication:pin.managedPublication,kind:'codex'});
    const client = new CodexAppServerClient({bin:ctx.binary,cwd:ctx.cwd,env:ctx.runtime.env,
      beforeExecute:ctx.guard,requestTimeoutMs:5000,credentialStore:ctx.explicit?.credentialStore});
    try {
      await client.initialize();
      const attachment = await client.attach({mode:'resume',threadId:plan.nativeId,cwd:ctx.cwd,
        ...(pin.model ? {model:pin.model,expectedModelProvider:pin.modelProvider} : {})});
      const read = await client.request('thread/read',{threadId:plan.nativeId,includeTurns:true});
      if (attachment.resumed !== true || attachment.sessionId !== plan.nativeId || read?.thread?.id !== plan.nativeId ||
          fs.realpathSync(read.thread.cwd) !== ctx.cwd) throw guardError('UW_HANDOFF_COLD_START_FAILED');
      const visible = (read.thread.turns || []).flatMap(turn => turn.items || []).flatMap(item =>
        item.type === 'agentMessage' ? [{role:'assistant',text:item.text}] : item.type === 'userMessage'
          ? [{role:'user',text:(item.content || []).filter(entry => entry.type === 'text').map(entry => entry.text).join('\n')}] : []);
      const expected = parseNativeText('botstudio',raw);
      if (JSON.stringify(visible) !== JSON.stringify(expected)) throw guardError('UW_NATIVE_HANDOFF_TEXT_MISMATCH');
      ctx.guard();
      return {verified:true,nativeSessionId:plan.nativeId,cwd:ctx.cwd,environmentIdentity:ctx.environmentIdentity};
    } finally {
      await client.close();
    }
  };
}
// Recovered availability alone is not delivery proof: older runs can
// have a transcript without the original confirmed result step.
function hasDurableNativeResult(service, spaceId, run, operation, readRows = threadId =>
  service.transcripts.read({spaceId, threadId}).messages) {
  if (!['committed', 'available'].includes(run.outputStatus) || !run.outputMessageId || run.outputError) return false;
  if (operation?.kind !== 'thread-execution' || operation.status !== 'confirmed' ||
      operation.intent?.runId !== run.id || operation.intent.threadId !== run.threadId) return false;
  const results = operation.steps?.filter(step => step.stepId === 'result');
  if (results?.length !== 1 || results[0].status !== 'confirmed') return false;
  const receipt = results[0].receipt;
  if (receipt?.runId !== run.id || receipt.messageId !== run.outputMessageId ||
      !/^[a-f0-9]{64}$/.test(receipt.outputDigest || '')) return false;
  const rows = readRows(run.threadId, run.outputMessageId).filter(row =>
    row.id === run.outputMessageId && row.runId === run.id && row.role === 'bot' && !row.resultRef);
  return rows.length === 1 && typeof rows[0].text === 'string' && Boolean(rows[0].text.trim()) &&
    sha(rows[0].text) === receipt.outputDigest;
}
// A confirmed operation disappears from the pending queue. Recheck its
// transcript before restoring a segment or admitting another follow-up.
function nativeRunsNeedReview(service, spaceId, threadId = null) {
  const transcripts = new Map();
  function readRows(id, messageId) {
    if (!transcripts.has(id)) {
      const index = new Map();
      for (const row of service.transcripts.read({ spaceId, threadId: id }).messages) {
        if (!index.has(row.id)) index.set(row.id, []);
        index.get(row.id).push(row);
      }
      transcripts.set(id, index);
    }
    return transcripts.get(id).get(messageId) || [];
  }
  return service.repository.listEntities({ spaceId, type: 'Run' }).some(run => {
    if (threadId !== null && run.threadId !== threadId) return false;
    if (run.outcomeUnknown || run.status === 'needs_review') return true;
    if (run.status !== 'done') return false;
    if (!run.operationId) return true;
    const op = service.repository.getOperation({ spaceId, operationId: run.operationId });
    return !hasDurableNativeResult(service, spaceId, run, op, readRows);
  });
}
const activeNativeCommits=new WeakMap();
function createNativeHandoffOwnerAction({service, authorizeThread, managedPublicationFor=null, enableReceiptStatus=false}) {
  if (!service?.handoffs || typeof authorizeThread !== 'function') throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
  const committing=activeNativeCommits.get(service)||new Map();
  activeNativeCommits.set(service,committing);
  return async ({action, spaceId, sourceThreadId, transactionId, operationId, previewDigest, instruction, expectedSegmentId}) => {
    const checkingReceipt = action === 'receipt';
    const restoringReceipt = action === 'receipt-context';
    if ((checkingReceipt || restoringReceipt) && !enableReceiptStatus) throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
    const usesSource = checkingReceipt || restoringReceipt || ['prepare','preview','send','resolve','timeline'].includes(action);
    if (!usesSource) {
      const tx = service.read(spaceId,'HandoffTransaction',transactionId);
      if (!['codex','claude'].includes(tx.nativeTarget)) throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
      sourceThreadId = tx.sourceThreadId;
    }
    const requested=service.thread(spaceId,sourceThreadId);
    const origin=requested.logicalHandoff ? service.thread(spaceId,requested.logicalHandoff.threadId) : requested;
    const allowed = await authorizeThread({spaceId, sourceThread:origin, action});
    if (typeof allowed?.executionChoice !== 'string' || !allowed.executionChoice ||
        service.thread(spaceId,origin.id).revision !== origin.revision ||
        service.thread(spaceId,requested.id).revision !== requested.revision) throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
    let source=requested;
    if(action==='preview'||action==='prepare'||action==='timeline'){
      if(requested.id!==origin.id)throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
      if(origin.handoffTargetThreadId){
        const driver=service.handoffs.resolveNativeLogicalDriver({spaceId,logicalThreadId:origin.id,
          ownerBotRef:origin.participatingBotRef||origin.botRef,forPlanning:true});
        source=service.thread(spaceId,driver.physicalThreadId);
      }
    }
    const target = allowed.nativeTarget ?? 'codex';
    if (!['codex','claude'].includes(target)) throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
    if (!usesSource) {
      const tx = service.read(spaceId,'HandoffTransaction',transactionId);
      if (action!=='cancel' && (tx.targetExecutionChoice !== allowed.executionChoice || tx.nativeTarget !== target)) throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
    }
    if (action === 'send' || checkingReceipt || restoringReceipt) {
      if (requested.id !== origin.id) throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
      const ownerBotRef=source.participatingBotRef || source.botRef;
      const driver=service.handoffs.resolveNativeLogicalDriver({spaceId,logicalThreadId:source.id,ownerBotRef,...(checkingReceipt || restoringReceipt ? {forPlanning:true} : {})});
      if(driver.physicalThreadId===source.id){
        if(restoringReceipt)return {ok:true,logicalThreadId:driver.logicalThreadId,state:'not-continued'};
        throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
      }
      if(!restoringReceipt && expectedSegmentId!==driver.physicalThreadId)throw guardError('UW_NATIVE_HANDOFF_SEGMENT_CHANGED');
      const active=service.thread(spaceId,driver.physicalThreadId);
      const previous=service.thread(spaceId,active.continuedFromThreadId);
      const authorized=service.read(spaceId,'HandoffTransaction',previous.handoffTransactionId);
      if(authorized.nativeTarget!==target || authorized.targetExecutionChoice!==allowed.executionChoice) {
        throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
      }
      if (restoringReceipt) {
        // Inspect only the current authorized logical segment. Never report any
        // prompt, operation key, run ID, filesystem path or neighbouring result.
        const open=service.repository.listPendingOperations({spaceId}).filter(op=>
          op.kind==='thread-execution'&&op.intent?.threadId===driver.physicalThreadId);
        const incomplete=open.some(op=>op.status==='needs_review'||op.intent.expectedControlEpoch!==driver.controlEpoch||
          !op.intent.runId||!['prepared','dispatched'].includes(op.status));
        const state=incomplete||nativeRunsNeedReview(service,spaceId,driver.physicalThreadId)?'needs-review':open.length?'accepted':'ready';
        return {ok:true,logicalThreadId:driver.logicalThreadId,segmentId:driver.physicalThreadId,state};
      }
      if (checkingReceipt) {
        const op=service.repository.getOperation({spaceId,operationId});
        if (op && (op.kind!=='thread-execution' || op.intent?.threadId!==driver.physicalThreadId ||
            op.intent?.expectedControlEpoch!==driver.controlEpoch || !op.intent?.runId)) {
          throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
        }
        let status='unconfirmed';
        if (op) {
          const run=service.read(spaceId,'Run',op.intent.runId);
          if (run.threadId!==driver.physicalThreadId || run.operationId!==operationId ||
              run.id!==op.intent.runId || run.deletedAt || run.archivedAt) throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
          if (run.outcomeUnknown===true || op.status==='needs_review' || run.status==='needs_review') status='needs-review';
          else if (op.status==='confirmed' && run.status==='done' && hasDurableNativeResult(service, spaceId, run, op)) status='completed';
          else if (op.status==='failed' && run.outcomeUnknown===false && run.status==='failed') status='failed';
          else if (op.status==='failed' && run.outcomeUnknown===false && run.status==='canceled') status='canceled';
          else if (['prepared','dispatched'].includes(op.status) && ['queued','running','waiting_input','approval'].includes(run.status)) status='accepted';
        }
        return {ok:true,logicalThreadId:driver.logicalThreadId,status};
      }
      if(enableReceiptStatus && nativeRunsNeedReview(service,spaceId,driver.physicalThreadId))throw guardError('UW_OUTCOME_UNKNOWN');
      const sent=await service.command({spaceId,scopeRevision:0,action:'sendThread',operationId,
        threadId:driver.physicalThreadId,expectedControlEpoch:driver.controlEpoch,text:instruction});
      if(!sent?.ok||!sent.runId)throw guardError('UW_NATIVE_HANDOFF_FAILED');
      return {ok:true,accepted:true,runId:sent.runId,logicalThreadId:driver.logicalThreadId};
    }
    if (action === 'resolve') {
      if(requested.id!==origin.id)throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
      const operation=service.repository.getOperation({spaceId,operationId});
      if(!operation)return {ok:true,transaction:null};
      const meta=operation.operationMetadata;
      if(meta?.schema!=='openbot.session-handoff-prepare/1'||!meta.transactionId)throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
      const tx=service.read(spaceId,'HandoffTransaction',meta.transactionId);
      const physical=service.thread(spaceId,tx.sourceThreadId);
      if(!['codex','claude'].includes(tx.nativeTarget)|| (physical.logicalHandoff?.threadId ?? physical.id)!==origin.id)
        throw guardError('UW_NATIVE_HANDOFF_NOT_AUTHORIZED');
      return {ok:true,transaction:{id:tx.id,status:tx.status}};
    }
    if (action === 'timeline') {
      const {timeline,omittedEarlier}=service.handoffs.nativeCarryPreview(spaceId,source,{projectTimeline:true});
      return {ok:true,logicalThreadId:origin.id,timeline,omittedEarlier};
    }
    if (action === 'preview') {
      const {digest,report} = service.handoffs.nativeCarryPreview(spaceId,source);
      return {ok:true,preview:{digest:sha([digest,target,allowed.executionChoice]),report,target}};
    }
    let result;
    if (action === 'prepare') {
      const {digest}=service.handoffs.nativeCarryPreview(spaceId,source);
      if (sha([digest,target,allowed.executionChoice]) !== previewDigest) throw guardError('UW_NATIVE_HANDOFF_SOURCE_CHANGED');
      const prepared = service.prepareHandoff({spaceId,sourceThreadId:source.id,operationId,nativeTarget:target,
        targetExecutionChoice:allowed.executionChoice,targetTransport:target === 'codex' ? 'appserver' : 'cli',previewDigest:digest});
      result = await service.advanceHandoffDraft({spaceId,transactionId:prepared.transaction.id});
    } else if (action === 'commit') {
      const key=JSON.stringify([spaceId,transactionId]);
      committing.set(key,(committing.get(key)||0)+1);
      try{result = await service.commitHandoff({spaceId,transactionId,operationId});}
      finally{const remaining=committing.get(key)-1;if(remaining)committing.set(key,remaining);else committing.delete(key);}
    } else if (action === 'cancel') {
      result = service.cancelHandoff({spaceId,transactionId,operationId});
    } else throw guardError('UW_NATIVE_HANDOFF_UNAVAILABLE');
    const tx = result.transaction;
    let nativeArtifacts;
    if (action==='cancel' && tx.status==='canceled'){
      // A staged Thread can outlive an interrupted publish. Its existence
      // means we cannot promise a file was never created; never delete an
      // unproven native file here or leak its path.
      try { nativeArtifacts=service.read(spaceId,'Thread',tx.targetThreadId) ? 'may-remain' : 'not-staged'; }
      catch (error) {
        nativeArtifacts=error?.code==='UW_NOT_FOUND' || error?.code==='NOT_FOUND' ? 'not-staged' : 'may-remain';
      }
      // Persist cancellation first. While another commit call is still active,
      // leave the publication untouched; an explicit retry may reconcile it.
      if(nativeArtifacts==='may-remain' && typeof managedPublicationFor==='function' &&
          !committing.has(JSON.stringify([spaceId,tx.id]))){
        try{
          const managed=managedPublicationFor({spaceId,target:tx.nativeTarget,tx});
          const retired=managed?.retire({transactionId:tx.id,verify:()=>service.read(spaceId,'HandoffTransaction',tx.id)});
          if(retired?.state==='quarantined')nativeArtifacts='quarantined';
        }catch{/* preserve and report the conservative outcome */}
      }
    }
    return {ok:true,transaction:{id:tx.id,status:tx.status,sourceThreadId:tx.sourceThreadId,
      ...(tx.status === 'committed' ? {targetThreadId:tx.targetThreadId} : {}),
      ...(nativeArtifacts ? {nativeArtifacts} : {})}};
  };
}

function validNativeHandoffInput(body,{enableReceiptStatus=false}={}) {
  if (!body || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      (!['preview','prepare','commit','cancel','send','resolve','timeline'].includes(body.action) &&
      !(enableReceiptStatus && ['receipt','receipt-context'].includes(body.action)))) return false;
  const preparing = body.action === 'prepare', sending = body.action === 'send';
  const checking=body.action==='receipt';
  const key = ['preview','prepare','send','resolve','timeline','receipt','receipt-context'].includes(body.action) ? 'sourceThreadId' : 'transactionId';
  const ids = ['spaceId','operationId',key];
  const names = ['action', ...ids, ...(preparing ? ['previewDigest'] : sending ? ['instruction','expectedSegmentId'] : checking ? ['expectedSegmentId'] : [])];
  if (Reflect.ownKeys(body).length !== names.length || !names.every(k => Object.hasOwn(body,k))) return false;
  const ref = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
  return ids.every(k => typeof body[k] === 'string' && ref.test(body[k])) &&
    (!preparing || (typeof body.previewDigest === 'string' && /^[a-f0-9]{64}$/.test(body.previewDigest))) &&
    (!checking || (typeof body.expectedSegmentId === 'string' && ref.test(body.expectedSegmentId))) &&
    (!sending || (typeof body.expectedSegmentId==='string' && ref.test(body.expectedSegmentId) && typeof body.instruction === 'string' && !!body.instruction.trim() && body.instruction.length<=6000 && !body.instruction.includes('\0')));
}
module.exports = { hasDurableNativeResult, nativeRunsNeedReview, createCodexNativeHandoffPreparer, createNativeHandoffOwnerAction, validNativeHandoffInput };
