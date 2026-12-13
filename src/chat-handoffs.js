(function(root, factory){
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotChatHandoffProjection = factory();
})(typeof window === 'object' ? window : this, function(){
  'use strict';
  var STATUSES = ['queued','running','done','failed','canceled','interrupted'];
  var DIRECTIONS = {sent:0,received:1,returned:2,feedback:3};
  function botId(value){ return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value) && ['constructor','prototype','__proto__'].indexOf(value)<0; }
  function id(value){ return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value) && ['constructor','prototype','__proto__'].indexOf(value)<0; }
  function time(value){ return typeof value==='number' && Number.isFinite(value) && value>0 ? value : 0; }
  function text(value, limit){ return typeof value==='string' ? value.slice(0,limit) : ''; }
  // Only the execution recorded for this retained task can establish attribution.
  // An installed agent, a transcript claim or the current Bot binding is not evidence.
  function execution(value, runId){
    if (!value || value.schema!==1 || !id(value.runId) || (runId && value.runId!==runId) ||
        !id(value.executorId) || !Number.isSafeInteger(value.generation) || value.generation<0) return null;
    var transport=value.transport;
    if (transport!==null && transport!=='cli' && transport!=='acp' &&
        !(transport==='appserver' && value.executorId==='agent:codex') &&
        !(transport==='agui' && /^agui:.+/.test(value.executorId))) return null;
    var out={schema:1,runId:value.runId,executorId:value.executorId,transport:transport,generation:value.generation};
    ['agentVersion','adapterVersion'].forEach(function(key){
      if (typeof value[key]==='string' && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$/.test(value[key]))out[key]=value[key];
    });
    return out;
  }
  function outcome(task){
    var check=task.activeAcceptance || task.activeAcceptanceResult;
    if(task.completionStatus==='unknown'||task.remoteSubmission==='unknown')return 'unknown';
    if(task.resultPending===true||task.resultError)return 'result-pending';
    if(task.completionStatus==='unmet'||(task.status==='done'&&check&&check.status==='unmet'))return 'unmet';
    if(task.status==='done'&&check&&check.status==='unverifiable')return 'unknown';
    return task.status==='done'?'completed':task.status;
  }
  // Retain only normalized categories. Provider text, local paths and
  // diagnostic details have no place in the public handoff timeline.
  const failureKinds=new Map([
    ['AGENT_AUTH_REQUIRED','auth'],['AUTH_UNAUTHORIZED','auth'],['CLAUDE_ACCESS','access'],
    ['AGENT_MODEL_INVALID','model'],['CLAUDE_MODEL','model'],['QUOTA_EXHAUSTED','quota'],
    ['RATE_LIMITED','limit'],['CLAUDE_RATE_LIMIT','limit'],['CLAUDE_GATEWAY','gateway'],
    ['CLAUDE_GATEWAY_PROTOCOL','protocol'],['CLAUDE_GATEWAY_REJECTED','rejected'],
    ['CLAUDE_NEW_SESSION','session'],['CLAUDE_CHANGED','changed'],['CLAUDE_ROUTE_CONFLICT','conflict'],
    ['AGENT_TIMEOUT','timeout'],['TASK_TIMEOUT','timeout'],['NETWORK_ERROR','network'],
    ['AGENT_NOT_INSTALLED','install'],['AGENT_CLI_NOT_FOUND','install']
  ]);
  function receipt(task){
    var runId=task.runId || task.id;
    var rec=task.status==='queued'?null:execution(task.execution,runId);
    var result={};
    if(rec)result.execution=rec;
    var phase=outcome(task);
    if(phase==='failed' && failureKinds.has(task.errorCode)){
      result.failureKind=failureKinds.get(task.errorCode);
      if(rec?.executorId==='agent:claude' && rec.transport==='cli' &&
          !['timeout','network','install'].includes(result.failureKind))result.connectionReview=true;
    }
    if(id(runId))result.executionEvent={schema:1,type:'task.snapshot',taskId:task.id,runId:runId,botId:task.botId,phase:phase};
    if(task.cancelPending===true && ['running','queued'].includes(phase)) result.cancelPending=true;
    if(time(task.endedAt)&&!['running','queued'].includes(task.status))result.ended=true;
    return result;
  }
  function eligible(task, currentId){
    return task && task.dispatchSource==='bot' && id(task.id) && botId(task.botId) && botId(task.delegatorBotId)
      && task.botId!==task.delegatorBotId && STATUSES.indexOf(task.status)>=0
      && (task.botId===currentId || task.delegatorBotId===currentId)
      && task.readOnly!==true && !task.spaceId && !task.workspaceId
      && (task.instanceId===undefined || task.instanceId===task.id);
  }
  // Keep the saved response, delivery evidence and exchange intact. Only
  // collapse a verbatim short answer after its owner has also answered this
  // exact run. A failure, truncated preview or missing receipt stays visible.
  function coveredDeliveries(bot, tasks) {
    var covered=new Set();
    if (!botId(bot?.id) || !Array.isArray(bot.messages) || !Array.isArray(tasks))return covered;
    var eligibleTasks=new Map(), replies=new Map();
    tasks.forEach(function(t){
      if(eligible(t,bot.id) && t.delegatorBotId===bot.id && outcome(t)==='completed' &&
          t.execution?.executorId==='agent:claude' && t.execution.runId===t.id &&
          t.parentRunId && typeof t.preview==='string' && t.preview.length===t.chars && t.chars>0 && t.chars<=400)
        eligibleTasks.set(t.id,t);
    });
    if(!eligibleTasks.size)return covered;
    bot.messages.forEach(function(m,index){
      if(m?.role==='bot' && !m.error && id(m.runId) && ['tool-run','executor-result'].includes(m.kind) && typeof m.text==='string')
        replies.set(m.runId,{index:index,text:m.text});
    });
    bot.messages.forEach(function(m,index){
      if(m?.kind!=='task' || m.taskResultSaved!==true || !m.consultationRunId ||
          m.taskConversationId!=='chat:'+bot.id || m.taskSourceRunId!==m.taskId || m.id!=='msg_'+m.taskId) return;
      var t=eligibleTasks.get(m.taskId),answer=replies.get(m.consultationRunId);
      if(!t||t.parentRunId!==m.consultationRunId||m.taskSourceBotId!==t.botId||!answer||answer.index<=index)return;
      var at=answer.text.indexOf(t.preview);
      if(at<0 || (at>0 && /[a-z0-9_]/i.test(answer.text[at-1]) && /^[a-z0-9_]/i.test(t.preview)) ||
         (/[a-z0-9_]$/i.test(t.preview) && /[a-z0-9_]/i.test(answer.text.charAt(at+t.chars)))) return;
      if (typeof m.text==='string' && m.text.includes(t.preview)) covered.add(index);
    });
    return covered;
  }

  /** Display-only personal-chat projection. Never changes messages or dispatches. */
  function project(input){
    input=input||{};
    if (input.context!=='personal' || !botId(input.botId)) return [];
    var bots=new Map(), seen=new Set(), groups=new Map();
    (Array.isArray(input.bots)?input.bots:[]).forEach(function(bot){ if(bot&&botId(bot.id))bots.set(bot.id,bot); });
    if(!bots.has(input.botId)) return [];
    var rows=(Array.isArray(input.tasks)?input.tasks:[]).filter(function(task){
      return eligible(task,input.botId);
    }).slice().sort(function(a,b){return time(b.createdAt)-time(a.createdAt)||a.id.localeCompare(b.id);}).slice(0,200);
    function add(task,direction,at){
      var peerId=task.botId===input.botId?task.delegatorBotId:task.botId;
      var peer=bots.get(peerId), runId=id(task.parentRunId)?task.parentRunId:'';
      var key=direction+':'+(runId||task.id);
      var group=groups.get(key);
      if(!group){group={id:key,direction:direction,at:at,runId:runId,taskIds:[],peerIds:[],items:[]};groups.set(key,group);}
      if(direction==='returned'||direction==='feedback')group.at=Math.max(group.at,at);
      else if(at)group.at=group.at?Math.min(group.at,at):at;
      var snapshotName=task.botId===input.botId?task.delegatorBotName:task.botName;
      group.taskIds.push(task.id);
      if(group.peerIds.indexOf(peerId)<0)group.peerIds.push(peerId);
      group.items.push(Object.assign(receipt(task),{taskId:task.id,peerId:peerId,peerName:text(peer&&peer.name||snapshotName,120)||peerId,
        deleted:!peer,status:task.status,title:text(task.title,160),at:at,
        resultPending:task.resultPending===true||!!task.resultError}));
    }
    rows.forEach(function(task){
      if(seen.has(task.id))return;seen.add(task.id);
      if(task.botId===input.botId)add(task,'received',time(task.createdAt));
      else {
        add(task,'sent',time(task.createdAt));
        if(time(task.endedAt) && ['done','failed','canceled','interrupted'].indexOf(task.status)>=0){
          if(outcome(task)==='completed')add(task,'returned',time(task.endedAt));
          else add(task,'feedback',time(task.endedAt));
        }
      }
    });
    return Array.from(groups.values()).map(function(group){
      group.items.sort(function(a,b){return a.at-b.at||a.taskId.localeCompare(b.taskId);});
      group.taskIds=group.items.map(function(item){return item.taskId;});
      group.peerIds=Array.from(new Set(group.items.map(function(item){return item.peerId;})));
      return group;
    }).sort(function(a,b){return a.at-b.at||DIRECTIONS[a.direction]-DIRECTIONS[b.direction]||a.id.localeCompare(b.id);});
  }
  return {project:project,eligible:eligible,execution:execution,outcome:outcome,coveredDeliveries:coveredDeliveries};
});
